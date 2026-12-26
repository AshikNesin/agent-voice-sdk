import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { createCallSession, type CallSession, type SessionTimings, type StandbyOption, type TaskInput, type UndeliveredInput } from "./session.ts";
import { attachRelay, createTicketStore } from "./relay.ts";
import { VoiceAdapterError, VoiceError, VoiceValidationError, redact } from "./errors.ts";
import type { VoiceClient } from "./client.ts";
import type { CallEndReason, CallEvent, LineConnect, VoiceSession } from "./types.ts";
import {
  toBrowserConnect,
  type BrowserConnect,
  type HangUpBody,
  type HangUpResult,
  type RedialBody,
  type RedialResult,
  type StartBody,
  type StartResult,
  type VoiceConfig,
  type VoiceHttpError,
} from "./wire.ts";

export interface SessionContext<User> {
  readonly user: User;
  readonly request: Request;
  /** The adapter this session is for. */
  readonly adapter: string;
}

export interface VoiceHandlerOptions<User = unknown> {
  /** Prove who is calling. Return the user, or throw a `Response` to refuse. Required. */
  authorize: (request: Request) => User | Promise<User>;
  /** Stable identity used to tie calls to their owner. Default: `user.id`, else `String(user)`. */
  ownerKey?: (user: User) => string;
  /** Instructions and history for the voice provider, per call. */
  session: (context: SessionContext<User>) => VoiceSession | Promise<VoiceSession>;
  /** Each hand-off reaches this once with the user's words and an abort signal. Return the words to speak. */
  onTask: (input: TaskInput<User>) => string | void | Promise<string | void>;
  /** A reply the provider never took, or a result that arrived after the call ended. */
  onUndelivered?: (input: UndeliveredInput & { readonly user: User }) => void | Promise<void>;
  /** Return text to say after `onTask` throws. Nothing is said by default. */
  onTaskError?: (input: TaskInput<User>, error: unknown) => string | void | Promise<string | void>;
  /** Audit hook for every event the browser receives. */
  onEvent?: (event: CallEvent, user: User) => void;
  /** Secrets (provider keys) stripped from every error message. */
  secrets?: readonly string[];
  /** Default `/api/voice`. Routes live at this path and `/redial`, `/hang-up`, `/ws` below it. */
  endpoint?: string;
  timings?: Partial<SessionTimings>;
  standby?: StandbyOption;
  cancelTasksOnHangUp?: boolean;
  /** Calls one owner may have at once. Default 1. */
  maxCallsPerOwner?: number;
  now?: () => number;
}

export interface VoiceHandler<User = unknown> {
  readonly endpoint: string;
  /** A standard Request → Response route handler. Mount it at `endpoint` and below. */
  fetch: (request: Request) => Promise<Response>;
  /** Adds the audio relay upgrade to a Node HTTP server. Needed only for relay adapters. */
  attach: (
    server: Server,
    options?: { path?: string; allowedOrigins?: (origin: string | undefined, req: IncomingMessage) => boolean },
  ) => { close(): void };
  readonly calls: CallRegistry<User>;
}

export interface CallRegistry<User = unknown> {
  get(callId: string): CallSession<User> | undefined;
  active(): readonly CallSession<User>[];
  /** End a call from the server. Resolves false when there is no live call with that id. */
  end(callId: string, reason?: CallEndReason): Promise<boolean>;
  /** End every call, for a server shutdown. */
  stop(reason?: CallEndReason): Promise<void>;
}

type Listener = (event: CallEvent) => void;
interface Entry<User> {
  session: CallSession<User>;
  readonly owner: string;
  readonly listeners: Set<Listener>;
}

export function createVoiceHandler<User = unknown>(voice: VoiceClient, options: VoiceHandlerOptions<User>): VoiceHandler<User> {
  const endpoint = normalizeEndpoint(options.endpoint ?? "/api/voice");
  const ownerKey = options.ownerKey ?? defaultOwnerKey<User>;
  const secrets = options.secrets ?? [];
  const maxPerOwner = options.maxCallsPerOwner ?? 1;
  const sessions = new Map<string, Entry<User>>();
  const tickets = createTicketStore();
  const clean = (text: string) => redact(text, secrets);

  const activeFor = (owner: string) => [...sessions.values()].filter((e) => e.owner === owner && e.session.status !== "ended");

  const findOwned = (callId: string, owner: string): Entry<User> | null => {
    const entry = sessions.get(callId);
    if (!entry) return null;
    if (entry.owner !== owner) throw new HttpFailure(403, "forbidden", "This call belongs to someone else.");
    return entry;
  };

  function connectFor(connect: LineConnect, callId: string, owner: string, request: Request): BrowserConnect {
    if (connect.kind !== "relay") return toBrowserConnect(connect);
    const ticket = tickets.issue({ callId, owner });
    return toBrowserConnect(connect, (t) => relayUrl(request, endpoint, t), ticket);
  }

  async function startCall(input: { user: User; owner: string; body: StartBody; request: Request }): Promise<StartResult> {
    const current = activeFor(input.owner).slice(0, maxPerOwner);
    if (current.length >= maxPerOwner) {
      if (!input.body.replaceCurrent) {
        throw new HttpFailure(409, "already_on_call", "Already on a call. End it first.", { callId: current[0]!.session.id });
      }
      for (const entry of current) await entry.session.end("hangup");
    }
    const requested = input.body.adapter;
    if (requested && !voice.names.includes(requested)) {
      throw new HttpFailure(400, "validation", `Unknown adapter "${requested}".`);
    }
    const adapterName = requested ?? voice.defaultAdapter;
    const user = input.user;
    let sessionConfig: VoiceSession;
    try {
      sessionConfig = await options.session({ user, request: input.request, adapter: adapterName });
    } catch (error) {
      throw HttpFailure.from(error, clean);
    }
    const callId = randomUUID();
    const entry: Entry<User> = { session: null as unknown as CallSession<User>, owner: input.owner, listeners: new Set() };
    const emit = (event: CallEvent) => {
      for (const listener of [...entry.listeners]) listener(event);
      options.onEvent?.(event, user);
      if (event.type === "ended") removeLater(callId);
    };
    const session = createCallSession<User>({
      client: voice,
      id: callId,
      owner: input.owner,
      user,
      session: sessionConfig,
      adapterRequested: requested,
      secrets,
      timings: options.timings,
      standby: options.standby,
      cancelTasksOnHangUp: options.cancelTasksOnHangUp,
      now: options.now,
      onTask: (task) => options.onTask(task),
      onUndelivered: options.onUndelivered && ((undelivered) => options.onUndelivered!({ ...undelivered, user })),
      onTaskError: options.onTaskError && ((error, task) => options.onTaskError!(task, error)),
      emit,
    });
    entry.session = session;
    sessions.set(callId, entry);
    try {
      const opened = await session.open({
        ...(input.body.offer ? { offer: input.body.offer } : {}),
        ...(input.body.offers ? { offers: input.body.offers } : {}),
      });
      return {
        callId,
        adapter: opened.adapter,
        status: "live",
        connect: connectFor(opened.connect, callId, input.owner, input.request),
        startedAt: session.startedAt,
      };
    } catch (error) {
      sessions.delete(callId);
      throw HttpFailure.from(error, clean);
    }
  }

  async function redialCall(input: { owner: string; body: RedialBody; request: Request }): Promise<RedialResult> {
    const entry = findOwned(input.body.callId, input.owner);
    if (!entry) throw new HttpFailure(404, "not_found", "No call with that id.");
    try {
      const opened = await entry.session.redial({
        ...(input.body.offer ? { offer: input.body.offer } : {}),
        ...(input.body.reason ? { reason: input.body.reason } : {}),
      });
      return { callId: entry.session.id, adapter: opened.adapter, connect: connectFor(opened.connect, entry.session.id, input.owner, input.request) };
    } catch (error) {
      throw HttpFailure.from(error, clean);
    }
  }

  async function hangUp(input: { owner: string; body: HangUpBody }): Promise<HangUpResult> {
    const found = input.body.callId ? [findOwned(input.body.callId, input.owner)].filter((e) => e !== null) : activeFor(input.owner);
    const live = found.filter((e) => e.session.status !== "ended");
    for (const entry of live) await entry.session.end("hangup");
    return { ended: live.length > 0, callId: live[0]?.session.id ?? null };
  }

  function eventStream(entry: Entry<User>): Response {
    const { session } = entry;
    let cleanup: () => void = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const encoder = new TextEncoder();
        const write = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            cleanup();
          }
        };
        const listener: Listener = (event) => write(`data: ${JSON.stringify(event)}\n\n`);
        const ping = setInterval(() => write(": ping\n\n"), 15_000);
        ping.unref?.();
        cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(ping);
          entry.listeners.delete(listener);
          session.detachListener();
        };
        entry.listeners.add(listener);
        session.attachListener();
        write(`data: ${JSON.stringify({ type: "snapshot", call: session.snapshot() })}\n\n`);
        if (session.status === "ended") setTimeout(cleanup, 0);
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  }

  function removeLater(callId: string): void {
    const timer = setTimeout(() => sessions.delete(callId), 30_000);
    timer.unref?.();
  }

  async function fetch(rawRequest: Request): Promise<Response> {
    const request = rawRequest instanceof Request ? rawRequest : new Request(rawRequest);
    const url = new URL(request.url);
    const route = routeFor(url.pathname, endpoint, url.searchParams, request.method);
    if (route instanceof Response) return route;
    if (!route) return json(404, { error: { code: "not_found", message: "Not a voice route." } });

    let user: User;
    try {
      user = await options.authorize(request);
      if (user === undefined || user === null) throw new Response(null, { status: 401 });
    } catch (error) {
      if (error instanceof Response) return error;
      return json(401, { error: { code: "unauthorized", message: clean(errorMessage(error)) } });
    }
    const owner = ownerKey(user);

    try {
      switch (route) {
        case "config":
          return json(200, { adapters: voice.names, defaultAdapter: voice.defaultAdapter, media: Object.fromEntries(voice.names.map((n) => [n, voice.get(n).media])) } satisfies VoiceConfig);
        case "events": {
          const entry = findOwned(url.searchParams.get("callId") ?? "", owner);
          if (!entry) return json(404, { error: { code: "not_found", message: "No call with that id." } });
          return eventStream(entry);
        }
        case "start":
          return json(201, await startCall({ user, owner, body: await readBody(request), request }));
        case "redial":
          return json(200, await redialCall({ owner, body: await readBody(request), request }));
        case "hang-up":
          return json(200, await hangUp({ owner, body: await readBody(request, true) }));
        case "relay":
          return json(426, { error: { code: "upgrade_required", message: "This route is a WebSocket relay." } });
      }
    } catch (error) {
      if (error instanceof HttpFailure) return json(error.status, error.toJson());
      if (error instanceof VoiceValidationError) return json(400, { error: { code: "validation", message: clean(error.message) } });
      if (error instanceof VoiceError) return json(409, { error: { code: error.code, message: clean(error.message) } });
      return json(500, { error: { code: "internal", message: clean(errorMessage(error)) } });
    }
    return json(404, { error: { code: "not_found", message: "Not a voice route." } });
  }

  const relayLookup = (ticket: string) => {
    const grant = tickets.redeem(ticket);
    if (!grant) return null;
    const entry = sessions.get(grant.callId);
    if (!entry || entry.owner !== grant.owner) return null;
    const media = entry.session.media();
    return media ? { owner: entry.owner, media } : null;
  };

  return {
    endpoint,
    fetch,
    attach(server, attachOptions) {
      return attachRelay(server, {
        path: attachOptions?.path ?? `${endpoint}/ws`,
        lookup: relayLookup,
        ...(attachOptions?.allowedOrigins ? { isOriginAllowed: attachOptions.allowedOrigins } : {}),
      });
    },
    calls: {
      get: (callId) => sessions.get(callId)?.session,
      active: () => [...sessions.values()].map((e) => e.session).filter((s) => s.status !== "ended"),
      async end(callId, reason = "hangup") {
        const entry = sessions.get(callId);
        if (!entry || entry.session.status === "ended") return false;
        await entry.session.end(reason);
        return true;
      },
      async stop(reason = "server_stop") {
        await Promise.all([...sessions.values()].map((e) => e.session.end(reason)));
      },
    },
  };
}

// ----- routing ----------------------------------------------------------------------------------

type Route = "config" | "events" | "start" | "redial" | "hang-up" | "relay";

function normalizeEndpoint(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function routeFor(pathname: string, endpoint: string, query: URLSearchParams, method: string): Route | Response | null {
  const expect = (route: Route, allowed: string): Route | Response =>
    method === allowed ? route : new Response(null, { status: 405, headers: { Allow: allowed } });
  if (pathname === endpoint) {
    if (method === "POST") return "start";
    if (method === "GET") return query.has("callId") ? "events" : "config";
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  }
  if (pathname === `${endpoint}/redial`) return expect("redial", "POST");
  if (pathname === `${endpoint}/hang-up`) return expect("hang-up", "POST");
  if (pathname === `${endpoint}/ws`) return expect("relay", "GET");
  return null;
}

export function relayUrl(request: Request, endpoint: string, ticket: string): string {
  const url = new URL(request.url);
  const scheme = url.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${url.host}${endpoint}/ws?ticket=${encodeURIComponent(ticket)}`;
}

async function readBody(request: Request, optional = false): Promise<any> {
  const text = await request.text();
  if (!text.trim()) {
    if (optional) return {};
    throw new HttpFailure(400, "validation", "Send a JSON body.");
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") throw new Error("not an object");
    return parsed;
  } catch {
    throw new HttpFailure(400, "validation", "Send a JSON body.");
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultOwnerKey<User>(user: User): string {
  const id = (user as { id?: unknown } | null | undefined)?.id;
  return id === undefined || id === null ? String(user) : String(id);
}

class HttpFailure extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
  toJson(): VoiceHttpError {
    return { error: { code: this.code, message: this.message, ...(this.extra as { adapter?: string }) } };
  }
  static from(error: unknown, clean: (text: string) => string): HttpFailure {
    if (error instanceof HttpFailure) return error;
    if (error instanceof VoiceValidationError) return new HttpFailure(400, "validation", clean(error.message));
    if (error instanceof VoiceAdapterError) {
      return new HttpFailure(ERROR_STATUS[error.code] ?? 502, error.code, clean(error.message), { adapter: error.adapter });
    }
    if (error instanceof VoiceError) return new HttpFailure(409, error.code, clean(error.message));
    return new HttpFailure(409, "conflict", clean(errorMessage(error)));
  }
}

const ERROR_STATUS: Record<VoiceAdapterError["code"], number> = {
  bad_key: 409,
  no_credit: 402,
  rate_limited: 429,
  session_limit: 429,
  connection_failed: 502,
  refused: 502,
  provider_error: 502,
};
