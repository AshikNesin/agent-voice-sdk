import { randomUUID } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import { VoiceAdapterError, VoiceValidationError, redact, scrubError, scrubRaw } from "../errors.ts";
import { createEmitter } from "../emitter.ts";
import { redialDirective } from "../text.ts";
import type { CallLine, Delivery, OpenCallInput, PendingSpeech, VoiceAdapter, VoiceCapabilities, VoiceEvent } from "../types.ts";

/**
 * OpenAI GPT-Live over WebRTC. The browser carries audio straight to OpenAI; the server
 * holds a sideband WebSocket to speak, add context, receive transcripts and hand-offs.
 */
export interface OpenAiNative {
  /** Default `marin`. */
  readonly voice?: string;
  /** How eagerly the model takes the floor. Default `medium`. */
  readonly speechEagerness?: "low" | "medium" | "high";
}

export type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

export interface LiveSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: RawData) => void): unknown;
  on(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface OpenAiLiveOptions {
  readonly apiKey: string;
  readonly model?: string;
  /** Default `marin`. */
  readonly voice?: string;
  readonly speechEagerness?: OpenAiNative["speechEagerness"];
  /** Seconds of quiet before the provider pauses. Default 20. */
  readonly idleTimeoutS?: number;
  /** Replace the network for tests. */
  readonly fetch?: Fetch;
  readonly createSocket?: (url: string, headers: Record<string, string>) => LiveSocket;
  readonly attachTimeoutMs?: number;
  /** `say()` resolves `unknown` after this long without an acknowledgement. Default 10 s. */
  readonly ackTimeoutMs?: number;
}

export const GPT_LIVE_MODEL = "gpt-live-1.2";
const SESSIONS_URL = "https://api.openai.com/v1/live/sessions";
const ATTACH_BASE = "wss://api.openai.com/v1/live/sessions";
const EAGERNESS = ["low", "medium", "high"] as const;

export const OPENAI_CAPABILITIES: VoiceCapabilities = {
  standby: "native",
  silentContext: true,
  serverSpeech: true,
  taskRequest: false,
};

type Parsed =
  | { kind: "event"; event: VoiceEvent }
  | { kind: "ack"; clientEventId?: string }
  | { kind: "incomplete"; clientEventId?: string }
  | null;

function defer<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function rawToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

function parseMessage(raw: string, apiKey: string): Parsed {
  // Audio mirrors the browser's WebRTC track over the data channel; never interesting here.
  if (raw.includes('"session.input_audio.append"') || raw.includes('"session.output_audio.delta"')) return null;
  let data: Record<string, any>;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data.type !== "string") return null;
  const id = typeof data.event_id === "string" ? data.event_id : randomUUID();
  const timestamps = typeof data.start_ms === "number" ? { at: data.start_ms } : {};
  switch (data.type) {
    case "session.started":
      return { kind: "event", event: { type: "started", id, raw: data } };
    case "session.paused":
      return { kind: "event", event: { type: "standby", id, raw: data } };
    case "session.resumed":
      return { kind: "event", event: { type: "awake", id, raw: data } };
    case "session.commentary.appended":
      return { kind: "ack", clientEventId: data.client_event_id };
    case "session.input_transcript.delta":
      return typeof data.delta === "string" ? { kind: "event", event: { type: "heard", id, delta: data.delta, ...timestamps, raw: data } } : null;
    case "session.output_transcript.delta":
      return typeof data.delta === "string" ? { kind: "event", event: { type: "said", id, delta: data.delta, ...timestamps, raw: data } } : null;
    case "session.delegation.created":
      return typeof data.delegation?.id === "string"
        ? { kind: "event", event: { type: "task", id, taskId: data.delegation.id, raw: data } }
        : null;
    case "session.usage.updated":
      return typeof data.usage?.seconds === "number" ? { kind: "event", event: { type: "usage", id, seconds: data.usage.seconds, raw: data } } : null;
    case "session.closed":
      return {
        kind: "event",
        event: {
          type: "closed",
          id,
          ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
          ...(typeof data.usage?.seconds === "number" ? { seconds: data.usage.seconds } : {}),
          raw: data,
        },
      };
    case "error": {
      const code = typeof data.error?.code === "string" ? data.error.code : undefined;
      const event: VoiceEvent = {
        type: "error",
        id,
        message: redact(String(data.error?.message ?? "Voice line error"), [apiKey]).slice(0, 240),
        ...(code ? { code } : {}),
        raw: data,
      };
      if (code === "context_injection_incomplete") {
        return { kind: "incomplete", clientEventId: data.client_event_id ?? data.error?.client_event_id };
      }
      return { kind: "event", event };
    }
    default:
      return null;
  }
}

function httpError(adapter: string, status: number, body: string, apiKey: string, started: boolean): VoiceAdapterError {
  let code = "";
  let message = "";
  try {
    const parsed = JSON.parse(body);
    code = String(parsed?.error?.code ?? parsed?.error?.type ?? "");
    message = String(parsed?.error?.message ?? "");
  } catch {
    message = body;
  }
  const combined = `${code} ${message}`.toLowerCase();
  const fail = (errorCode: VoiceAdapterError["code"], text: string) =>
    new VoiceAdapterError({ adapter, code: errorCode, message: text, started });
  if (status === 401 || status === 403) return fail("bad_key", "OpenAI rejected the API key.");
  if (status === 402 || /insufficient_quota|billing|quota/.test(combined)) return fail("no_credit", "The OpenAI account is out of credit.");
  if (status === 429) return fail(/context|session|length|duration/.test(combined) ? "session_limit" : "rate_limited", "OpenAI rate limited the voice call.");
  return fail("provider_error", `OpenAI refused the voice line: ${redact(message || `HTTP ${status}`, [apiKey]).slice(0, 200)}`);
}

function buildSessionBody(input: OpenCallInput<OpenAiNative>, options: Required<Pick<OpenAiLiveOptions, "model" | "voice" | "speechEagerness" | "idleTimeoutS">>) {
  const native = input.session.native ?? {};
  const items: Record<string, unknown>[] = input.history.map((line) => ({
    type: "message",
    role: line.role,
    content: [{ type: line.role === "user" ? "input_text" : "output_text", text: line.text }],
  }));
  if (input.reconnecting) {
    const directive = redialDirective(input.openingSpeech);
    if (directive) items.push({ type: "message", role: "developer", content: [{ type: "input_text", text: directive }] });
  }
  const session: Record<string, unknown> = {
    model: options.model,
    instructions: input.session.instructions,
    delegation: { type: "client" },
    audio: { output: { voice: native.voice ?? options.voice } },
    speech_eagerness: native.speechEagerness ?? options.speechEagerness,
    input: items,
    client: {
      data_channel: {
        allowed_client_events: ["session.close"],
        allowed_server_events: [
          { type: "session.started" },
          { type: "session.paused" },
          { type: "session.resumed" },
          { type: "session.input_transcript.delta" },
          { type: "session.output_transcript.delta" },
          { type: "session.closed" },
          { type: "error" },
        ],
      },
    },
  };
  if (input.standby) {
    session.wake_policy = { type: "speech" };
    session.idle_timeout_s = options.idleTimeoutS;
  }
  return { session, transport: { type: "webrtc", sdp: input.offer } };
}

export function openaiLive(options: OpenAiLiveOptions): VoiceAdapter<"openai", OpenAiNative> {
  if (!options.apiKey) throw new VoiceValidationError("openaiLive needs an apiKey.", "apiKey");
  const send = options.fetch ?? ((url, init) => fetch(url, init));
  const openSocket = options.createSocket ?? ((url, headers) => new WebSocket(url, { headers }));
  const settings = {
    model: options.model ?? GPT_LIVE_MODEL,
    voice: options.voice ?? "marin",
    speechEagerness: options.speechEagerness ?? "medium",
    idleTimeoutS: options.idleTimeoutS ?? 20,
  };
  const ackTimeoutMs = options.ackTimeoutMs ?? 10_000;
  const attachTimeoutMs = options.attachTimeoutMs ?? 10_000;
  const apiKey = options.apiKey;

  const closeSession = (sessionId: string) =>
    new Promise<void>((resolve) => {
      const socket = openSocket(`${ATTACH_BASE}/${encodeURIComponent(sessionId)}/attach`, { Authorization: `Bearer ${apiKey}` });
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 5_000);
      socket.on("open", () => {
        try {
          socket.send(JSON.stringify({ type: "session.close", event_id: randomUUID() }));
        } catch {}
        socket.close();
        done();
      });
      socket.on("error", done);
      socket.on("close", done);
    });

  return {
    name: "openai",
    mode: "server",
    media: "webrtc",
    capabilities: OPENAI_CAPABILITIES,

    validate(session) {
      const native = session.native as OpenAiNative | undefined;
      if (!native) return;
      if (native.speechEagerness !== undefined && !EAGERNESS.includes(native.speechEagerness)) {
        throw new VoiceValidationError(`openai: speechEagerness must be one of ${EAGERNESS.join(", ")}.`, "native.speechEagerness");
      }
      if (native.voice !== undefined && typeof native.voice !== "string") {
        throw new VoiceValidationError("openai: voice must be a string.", "native.voice");
      }
      for (const key of Object.keys(native)) {
        if (key !== "voice" && key !== "speechEagerness") {
          throw new VoiceValidationError(`openai: unknown session option "${key}".`, `native.${key}`);
        }
      }
    },

    async open(input) {
      let response: Response;
      try {
        response = await send(SESSIONS_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(buildSessionBody(input, settings)),
        });
      } catch (error) {
        throw new VoiceAdapterError({
          adapter: "openai",
          code: "connection_failed",
          message: `Could not reach OpenAI: ${scrubError(error, [apiKey])}`,
          cause: error,
        });
      }
      const body = await response.text();
      if (!response.ok) throw httpError("openai", response.status, body, apiKey, false);
      let created: { session?: { id?: unknown }; transport?: { sdp?: unknown } };
      try {
        created = JSON.parse(body);
      } catch {
        throw new VoiceAdapterError({ adapter: "openai", code: "provider_error", message: "OpenAI returned an unexpected live session response." });
      }
      const sessionId = created.session?.id;
      const answer = created.transport?.sdp;
      if (typeof sessionId !== "string" || typeof answer !== "string") {
        throw new VoiceAdapterError({ adapter: "openai", code: "provider_error", message: "OpenAI returned a live session without an id or SDP answer." });
      }

      const socket = openSocket(`${ATTACH_BASE}/${encodeURIComponent(sessionId)}/attach`, { Authorization: `Bearer ${apiKey}` });
      const emitter = createEmitter();
      const pending = new Map<string, { item: PendingSpeech; resolve: (d: Delivery) => void; timer?: ReturnType<typeof setTimeout> }>();
      const refused: PendingSpeech[] = [];
      const lost: PendingSpeech[] = [];
      const queued: string[] = [];
      let isOpen = socket.readyState === WebSocket.OPEN;
      let closed = false;
      let emittedClose = false;
      const finalized = defer<void>();

      const emit = (event: VoiceEvent) => {
        emitter.emit(event.type === "error" ? { ...event, raw: scrubRaw(event.raw, [apiKey]) } : event);
      };
      const sendPayload = (payload: Record<string, unknown>) => {
        if (closed) return;
        const encoded = JSON.stringify(payload);
        if (isOpen && socket.readyState === WebSocket.OPEN) socket.send(encoded);
        else queued.push(encoded);
      };
      const settle = (entry: { resolve: (d: Delivery) => void; timer?: ReturnType<typeof setTimeout> }, delivery: Delivery) => {
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve(delivery);
      };

      try {
        await new Promise<void>((resolve, reject) => {
          let attached = false;
          const fail = (message: string) => {
            if (attached) return;
            attached = true;
            clearTimeout(timer);
            reject(new Error(message));
          };
          const timer = setTimeout(() => fail("OpenAI did not answer in time."), attachTimeoutMs);
          const onOpen = () => {
            isOpen = true;
            for (const frame of queued.splice(0)) socket.send(frame);
            if (!attached) {
              attached = true;
              clearTimeout(timer);
              resolve();
            }
          };
          if (isOpen) onOpen();
          socket.on("open", onOpen);
          socket.on("message", (data) => {
            const parsed = parseMessage(rawToString(data), apiKey);
            if (!parsed) return;
            if (parsed.kind === "ack" || parsed.kind === "incomplete") {
              const key = parsed.clientEventId && pending.has(parsed.clientEventId) ? parsed.clientEventId : pending.keys().next().value;
              if (key !== undefined) {
                const entry = pending.get(key)!;
                settle(entry, parsed.kind === "ack" ? "accepted" : "refused");
                if (parsed.kind === "incomplete") refused.push(entry.item);
                pending.delete(key);
              }
              return;
            }
            if (parsed.event.type === "closed") {
              finalized.resolve();
              // Pending replies die with the session; they stay undelivered for replay.
              for (const entry of pending.values()) {
                settle(entry, "unknown");
                lost.push(entry.item);
              }
              pending.clear();
              // A closed that answers our own session.close is not a drop.
              if (emittedClose) return;
              emittedClose = true;
            }
            emit(parsed.event);
          });
          socket.on("error", (error) => {
            const clean = scrubError(error, [apiKey]);
            if (!attached) return fail(clean);
            emit({ type: "error", message: clean });
          });
          socket.on("close", () => {
            isOpen = false;
            closed = true;
            finalized.resolve();
            if (!attached) return fail("The voice sideband closed before attaching.");
            if (!emittedClose) {
              emittedClose = true;
              emit({ type: "closed" });
            }
          });
        });
      } catch (error) {
        closed = true;
        try {
          socket.close();
        } catch {}
        void closeSession(sessionId).catch(() => {});
        throw new VoiceAdapterError({
          adapter: "openai",
          code: "connection_failed",
          message: `Could not attach the OpenAI voice sideband: ${scrubError(error, [apiKey])}`,
          started: true,
        });
      }

      const say = (text: string, taskId?: string): Promise<Delivery> => {
        if (closed) return Promise.resolve("unknown");
        const eventId = randomUUID();
        return new Promise<Delivery>((resolve) => {
          const timer = setTimeout(() => {
            if (pending.delete(eventId)) resolve("unknown");
          }, ackTimeoutMs);
          timer.unref?.();
          pending.set(eventId, { item: { text, taskId }, resolve, timer });
          sendPayload({ type: "session.commentary.append", event_id: eventId, delegation_id: taskId ?? null, content: text });
        });
      };

      const line: CallLine = {
        id: sessionId,
        connect: { kind: "webrtc", answer },
        onEvent(listener) {
          return emitter.onEvent(listener);
        },
        say,
        context(text, taskId) {
          sendPayload({ type: "session.thinking.append", event_id: randomUUID(), delegation_id: taskId ?? null, content: text });
        },
        instruct(text) {
          sendPayload({ type: "session.instructions.append", event_id: randomUUID(), delegation_id: null, content: text });
        },
        undelivered() {
          return [...refused, ...lost, ...[...pending.values()].map((p) => p.item)];
        },
        async close() {
          if (closed) return;
          closed = true;
          emittedClose = true;
          try {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: "session.close", event_id: randomUUID() }));
              const giveUp = setTimeout(finalized.resolve, 3_000);
              await finalized.promise;
              clearTimeout(giveUp);
            }
          } finally {
            try {
              socket.close();
            } catch {}
            for (const entry of pending.values()) {
              settle(entry, "unknown");
              lost.push(entry.item);
            }
            pending.clear();
          }
        },
      };
      for (const item of input.openingSpeech) void say(item.text, item.taskId);
      return line;
    },
  };
}

