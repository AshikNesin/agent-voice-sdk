import { canTransition, reasonFromClose } from "./machine.ts";
import { redact, scrubError } from "./errors.ts";
import type { VoiceClient } from "./client.ts";
import { recentHistory, spokenText } from "./text.ts";
import type {
  CallEndReason,
  CallEvent,
  CallLine,
  CallSnapshot,
  CallStatus,
  Delivery,
  LineConnect,
  PendingSpeech,
  ReconnectReason,
  TranscriptLine,
  VoiceAdapter,
  VoiceEvent,
  VoiceSession,
} from "./types.ts";

export interface SessionTimings {
  /** Quiet time after the user stops talking before a hand-off is dispatched. */
  handoffWaitMs: number;
  /** Silence that ends the call. Paused while work runs. */
  idleMs: number;
  /** How long a reconnect may take, in total, before the call ends. */
  reconnectWindowMs: number;
  maxReconnectAttempts: number;
  /** How long the browser may be gone before the call ends. `0` disables. */
  pageGoneMs: number;
}

export const DEFAULT_TIMINGS: SessionTimings = {
  handoffWaitMs: 700,
  idleMs: 5 * 60_000,
  reconnectWindowMs: 60_000,
  maxReconnectAttempts: 5,
  pageGoneMs: 30_000,
};

export type StandbyOption = "off" | "on" | { readonly wakeToSpeak: boolean };

/** What the app can do to a live call from inside `onTask`. */
export interface CallHandle<User = unknown> {
  readonly id: string;
  readonly adapter: string;
  readonly user: User;
  status(): CallStatus;
  /** Words for the provider to say now. Resolves once the provider takes them, refuses them or the line goes. */
  say(text: string, taskId?: string): Promise<Delivery>;
  /** Facts for the provider to know silently, if it can. */
  context(text: string, taskId?: string): void;
  /** A change of behaviour for the provider. */
  instruct(text: string): void;
  transcript(): readonly TranscriptLine[];
  end(reason?: CallEndReason): Promise<void>;
}

export interface TaskInput<User = unknown> {
  readonly taskId: string;
  /** The user's words, from the provider when it gives them, else from the transcript. */
  readonly request: string;
  readonly call: CallHandle;
  readonly user: User;
  /** Aborted when the call ends and `cancelTasksOnHangUp` is on. */
  readonly signal: AbortSignal;
}

export interface UndeliveredInput {
  readonly taskId?: string;
  readonly request?: string;
  readonly result: string;
  readonly reason: "call_ended" | "refused";
}

export interface CallSessionOptions<User = unknown> {
  readonly client: VoiceClient;
  readonly id: string;
  readonly owner: string;
  readonly user: User;
  readonly session: VoiceSession;
  /** Values (API keys) removed from every message that leaves the SDK. */
  readonly secrets?: readonly string[];
  readonly adapterRequested?: string;
  readonly timings?: Partial<SessionTimings>;
  readonly standby?: StandbyOption;
  readonly cancelTasksOnHangUp?: boolean;
  readonly onTask: (input: TaskInput<User>) => string | void | Promise<string | void>;
  readonly onUndelivered?: (input: UndeliveredInput) => void | Promise<void>;
  /** Return text to say after a task throws; nothing is said by default. */
  readonly onTaskError?: (error: unknown, input: TaskInput<User>) => string | void | Promise<string | void>;
  readonly emit: (event: CallEvent) => void;
  readonly now?: () => number;
}

export interface OpenResult {
  readonly adapter: string;
  readonly connect: LineConnect;
}

export interface CallSession<User = unknown> {
  readonly id: string;
  readonly owner: string;
  readonly user: User;
  readonly adapter: string | null;
  readonly status: CallStatus;
  readonly startedAt: number;
  readonly secrets: readonly string[];
  open(input?: { offer?: string; offers?: Readonly<Record<string, string>> }): Promise<OpenResult>;
  redial(input?: { offer?: string; reason?: "wake" }): Promise<OpenResult>;
  /** The relay for the current line, when the server carries audio. */
  media(): CallLine["media"];
  say(text: string, taskId?: string): Promise<Delivery>;
  context(text: string, taskId?: string): void;
  instruct(text: string): void;
  end(reason?: CallEndReason): Promise<void>;
  snapshot(): CallSnapshot;
  /** The browser is listening again. */
  attachListener(): void;
  detachListener(): void;
  readonly listenerCount: number;
  readonly ended: Promise<void>;
}

export class CallSessionImpl<User = unknown> implements CallSession<User> {
  readonly id: string;
  readonly owner: string;
  readonly user: User;
  adapter: string | null = null;
  status: CallStatus = "connecting";
  readonly startedAt: number;
  readonly secrets: readonly string[];
  listenerCount = 0;

  readonly #client: VoiceClient;
  readonly #session: VoiceSession;
  readonly #adapterRequested: string | undefined;
  readonly #timings: SessionTimings;
  readonly #standby: StandbyOption;
  readonly #cancelTasksOnHangUp: boolean;
  readonly #onTask: CallSessionOptions<User>["onTask"];
  readonly #onUndelivered: CallSessionOptions<User>["onUndelivered"];
  readonly #onTaskError: CallSessionOptions<User>["onTaskError"];
  readonly #emit: (event: CallEvent) => void;
  readonly #now: () => number;

  #adapter: VoiceAdapter<any, any> | null = null;
  #line: CallLine | null = null;
  #offLine: () => void = () => {};
  #transcript: TranscriptLine[] = [];
  #captionSeq = 0;
  #handedOffIndex = 0;
  #seenEventIds = new Set<string>();
  #handledTasks = new Set<string>();
  #reportedUndelivered = new Set<string>();
  #pending: PendingSpeech[] = [];
  #working = false;
  #tasks = new Map<string, AbortController>();
  #warning: string | null = null;
  #handoffTimer: ReturnType<typeof setTimeout> | undefined;
  #pendingTask: { taskId: string; request?: string } | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #pageGoneTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnect = { attempts: 0, startedAt: 0, reason: null as ReconnectReason | null };
  #liveSince: number | null = null;
  #liveMs = 0;
  #reportedSeconds = 0;
  #ending: Promise<void> | null = null;
  readonly #ended: Promise<void>;
  #resolveEnded: () => void = () => {};

  constructor(options: CallSessionOptions<User>) {
    this.id = options.id;
    this.owner = options.owner;
    this.user = options.user;
    this.#client = options.client;
    this.#session = options.session;
    this.#adapterRequested = options.adapterRequested;
    this.#timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.#standby = options.standby ?? "on";
    this.#cancelTasksOnHangUp = options.cancelTasksOnHangUp ?? false;
    this.#onTask = options.onTask;
    this.#onUndelivered = options.onUndelivered;
    this.#onTaskError = options.onTaskError;
    this.#emit = options.emit;
    this.#now = options.now ?? (() => Date.now());
    this.startedAt = this.#now();
    this.secrets = [...(options.secrets ?? [])];
    this.#ended = new Promise<void>((resolve) => {
      this.#resolveEnded = resolve;
    });
  }

  get ended(): Promise<void> {
    return this.#ended;
  }

  media() {
    return this.#line?.media;
  }

  snapshot(): CallSnapshot {
    return {
      callId: this.id,
      adapter: this.adapter ?? "",
      status: this.status,
      working: this.#working,
      startedAt: this.startedAt,
      transcript: this.#transcript.slice(-100),
      warning: this.#warning,
    };
  }

  // ----- opening and reconnecting -----------------------------------------------------------

  async open(input: { offer?: string; offers?: Readonly<Record<string, string>> } = {}): Promise<OpenResult> {
    if (this.status !== "connecting") throw new Error("Call already opened.");
    const { adapter, line } = await this.#client.open(
      this.#adapterRequested,
      {
        session: this.#session,
        history: recentHistory(this.#session.history),
        openingSpeech: [],
        reconnecting: false,
        standby: this.#standby !== "off",
      },
      { offerFor: (name) => input.offers?.[name] ?? (input.offers ? undefined : input.offer) },
    );
    this.#adapter = adapter;
    this.adapter = adapter.name;
    this.#attachLine(line);
    this.#setLive();
    this.#emit({ type: "state", callId: this.id, status: "live", working: false });
    return { adapter: adapter.name, connect: line.connect };
  }

  async redial(input: { offer?: string; reason?: "wake" } = {}): Promise<OpenResult> {
    if (!this.#adapter || this.#ending) throw new Error("Call is ending.");
    const adapter = this.#adapter;
    if (this.status === "ended") throw new Error("Call has ended.");

    const waking = input.reason === "wake" && this.status === "standby";
    if (this.status !== "reconnecting") {
      if (!canTransition(this.status, "reconnecting")) throw new Error("This call cannot reconnect right now.");
      this.#beginReconnect(waking ? "wake" : this.#reconnect.reason ?? "dropped");
    }
    const now = this.#now();
    if (
      this.#reconnect.attempts >= this.#timings.maxReconnectAttempts ||
      now - this.#reconnect.startedAt >= this.#timings.reconnectWindowMs
    ) {
      await this.end("reconnect_failed");
      throw new Error("Could not reconnect the voice line.");
    }
    this.#reconnect.attempts += 1;

    const oldLine = this.#line;
    if (oldLine) this.#queue(oldLine.undelivered());
    const openingSpeech = this.#pending;
    this.#pending = [];

    let line: CallLine;
    try {
      line = await adapter.open({
        session: this.#session,
        history: recentHistory([...this.#session.history, ...this.#transcript.map(toSpoken)]),
        ...(input.offer ? { offer: input.offer } : {}),
        openingSpeech,
        reconnecting: true,
        standby: this.#standby !== "off",
      });
    } catch (error) {
      const after = this.#now();
      const expired =
        this.#reconnect.attempts >= this.#timings.maxReconnectAttempts ||
        after - this.#reconnect.startedAt >= this.#timings.reconnectWindowMs;
      this.#pending = [...openingSpeech, ...this.#pending];
      if (expired && !this.#ending) {
        await this.end("reconnect_failed");
      }
      throw error;
    }
    if (this.#ending || this.status !== "reconnecting") {
      await line.close().catch(() => {});
      throw new Error("Reconnect was superseded.");
    }

    this.#offLine();
    if (oldLine && oldLine !== line) void oldLine.close().catch(() => {});
    this.#attachLine(line);
    this.#setLive();
    this.#emit({ type: "state", callId: this.id, status: "live", working: this.#working });
    return { adapter: adapter.name, connect: line.connect };
  }

  #attachLine(line: CallLine): void {
    this.#line = line;
    this.#offLine = line.onEvent((event) => this.#onLineEvent(event));
  }

  #setLive(): void {
    if (this.#liveSince === null) this.#liveSince = this.#now();
    this.status = "live";
    this.#reconnect = { attempts: 0, startedAt: 0, reason: null };
    this.#clearReconnectTimer();
    this.#resetIdleTimer();
  }

  #beginReconnect(reason: ReconnectReason): void {
    this.#accumulateLive();
    this.status = "reconnecting";
    this.#reconnect = { attempts: 0, startedAt: this.#now(), reason };
    this.#clearIdleTimer();
    this.#clearReconnectTimer();
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.status === "reconnecting" && !this.#ending) void this.end("reconnect_failed");
    }, this.#timings.reconnectWindowMs);
    this.#reconnectTimer.unref?.();
    this.#emit({ type: "state", callId: this.id, status: "reconnecting", working: this.#working });
    this.#emit({ type: "redial", callId: this.id, reason, attempt: this.#reconnect.attempts + 1 });
  }

  // ----- speaking ---------------------------------------------------------------------------

  say(text: string, taskId?: string): Promise<Delivery> {
    const clean = spokenText(text);
    if (!clean || this.#ending || this.status === "ended") return Promise.resolve("unknown");
    if (this.status === "reconnecting") {
      this.#queue([{ text: clean, taskId }]);
      return Promise.resolve("unknown");
    }
    if (this.status === "standby") {
      const reopen = this.#adapter?.capabilities.standby === "reopen";
      if (reopen) {
        // The adapter wakes its own line; it reports `awake` when it has.
        return this.#line!.say(clean, taskId);
      }
      this.#queue([{ text: clean, taskId }]);
      if (typeof this.#standby === "object" && this.#standby.wakeToSpeak) this.#beginReconnect("wake");
      return Promise.resolve("unknown");
    }
    return this.#deliver(this.#line!.say(clean, taskId), { text: clean, taskId });
  }

  #deliverText(text: string, taskId: string | undefined): Promise<Delivery> {
    const clean = spokenText(text);
    if (!clean || this.#ending || this.status !== "live") return Promise.resolve("unknown");
    return this.#deliver(this.#line!.say(clean, taskId), { text: clean, taskId });
  }

  async #deliver(promise: Promise<Delivery>, item: PendingSpeech): Promise<Delivery> {
    try {
      const delivery = await promise;
      if (delivery === "refused") {
        await this.#reportUndelivered({ taskId: item.taskId, result: item.text, reason: "refused" });
      }
      return delivery;
    } catch (error) {
      this.#warn(`The voice provider refused a reply: ${scrubError(error, this.secrets)}`);
      return "refused";
    }
  }

  context(text: string, taskId?: string): void {
    const clean = spokenText(text);
    if (!clean || this.#ending || this.status !== "live") return;
    this.#line?.context?.(clean, taskId);
  }

  instruct(text: string): void {
    const clean = spokenText(text);
    if (!clean || this.#ending || this.status !== "live") return;
    this.#line?.instruct?.(clean);
  }

  #queue(items: readonly PendingSpeech[]): void {
    for (const item of items) {
      const text = item.text.trim();
      if (!text) continue;
      if (this.#pending.some((p) => p.text === text && p.taskId === item.taskId)) continue;
      this.#pending.push({ text, ...(item.taskId ? { taskId: item.taskId } : {}) });
    }
  }

  #flushPending(): void {
    if (this.status !== "live") return;
    const items = this.#pending;
    this.#pending = [];
    for (const item of items) void this.#deliverText(item.text, item.taskId);
  }

  // ----- provider events --------------------------------------------------------------------

  #onLineEvent(event: VoiceEvent): void {
    if (this.#ending) return;
    if (event.id) {
      if (this.#seenEventIds.has(event.id)) return;
      this.#seenEventIds.add(event.id);
      if (this.#seenEventIds.size > 2_000) {
        const first = this.#seenEventIds.values().next().value;
        if (first !== undefined) this.#seenEventIds.delete(first);
      }
    }
    switch (event.type) {
      case "heard":
        this.#caption("user", event.delta, event.complete);
        this.#resetIdleTimer();
        return;
      case "said":
        this.#caption("assistant", event.delta, event.complete);
        this.#resetIdleTimer();
        return;
      case "task":
        this.#onTaskEvent(event.taskId, event.request);
        this.#resetIdleTimer();
        return;
      case "usage":
        this.#reportedSeconds = Math.max(this.#reportedSeconds, Math.ceil(event.seconds));
        this.#emit({ type: "usage", callId: this.id, seconds: this.#connectedSeconds() });
        return;
      case "standby":
        if (this.status === "live" && canTransition("live", "standby")) {
          this.status = "standby";
          this.#emit({ type: "state", callId: this.id, status: "standby", working: this.#working });
        }
        return;
      case "awake":
        if (this.status === "standby" && canTransition("standby", "live")) {
          this.status = "live";
          this.#emit({ type: "state", callId: this.id, status: "live", working: this.#working });
          this.#flushPending();
        }
        this.#resetIdleTimer();
        return;
      case "error":
        this.#lineError(event);
        return;
      case "closed": {
        if (typeof event.seconds === "number") {
          this.#reportedSeconds = Math.max(this.#reportedSeconds, Math.ceil(event.seconds));
        }
        if (this.#line) this.#queue(this.#line.undelivered());
        if (this.status === "reconnecting") return;
        if (canTransition(this.status, "reconnecting")) this.#beginReconnect(reasonFromClose(event.reason));
        else void this.end("line_closed");
        return;
      }
      default:
        return;
    }
  }

  #caption(speaker: "user" | "assistant", delta: string, complete = false): void {
    if (!delta) return;
    const last = this.#transcript.at(-1);
    const canExtend =
      last !== undefined &&
      last.speaker === speaker &&
      (speaker === "assistant" || this.#transcript.length - 1 >= this.#handedOffIndex);
    let line: TranscriptLine;
    if (canExtend && last) {
      // A completed segment followed by another is a new sentence: keep a space between them.
      const sep = complete && last.text.length > 0 && !/\s$/.test(last.text) && !/^\s/.test(delta) ? " " : "";
      line = { ...last, text: last.text + sep + delta };
      this.#transcript[this.#transcript.length - 1] = line;
    } else {
      line = { id: `c${++this.#captionSeq}`, speaker, text: delta, at: this.#now() };
      this.#transcript.push(line);
    }
    this.#emit({ type: "caption", callId: this.id, line });
  }

  #onTaskEvent(taskId: string, request: string | undefined): void {
    if (this.#handledTasks.has(taskId)) return;
    this.#handledTasks.add(taskId);
    // One hand-off per pause: a second task inside the wait window replaces the first
    // and their words are merged by the transcript.
    const merged = request ?? this.#pendingTask?.request;
    this.#pendingTask = { taskId, ...(merged ? { request: merged } : {}) };
    if (this.#handoffTimer) clearTimeout(this.#handoffTimer);
    this.#handoffTimer = setTimeout(() => {
      this.#handoffTimer = undefined;
      const pending = this.#pendingTask;
      this.#pendingTask = null;
      if (pending) void this.#dispatchTask(pending.taskId, pending.request);
    }, this.#timings.handoffWaitMs);
    this.#handoffTimer.unref?.();
  }

  async #dispatchTask(taskId: string, request: string | undefined): Promise<void> {
    if (this.#ending) return;
    const words = this.#transcript
      .slice(this.#handedOffIndex)
      .filter((line) => line.speaker === "user")
      .map((line) => line.text.trim())
      .filter(Boolean)
      .join(" ")
      .trim();
    this.#handedOffIndex = this.#transcript.length;
    const finalRequest = (request ?? words).trim();
    if (!finalRequest) {
      this.#warn("The voice provider asked for work without the user's words.");
      return;
    }
    this.#setWorking(true);
    const controller = new AbortController();
    this.#tasks.set(taskId, controller);
    const input: TaskInput<User> = { taskId, request: finalRequest, call: this.#handle(), user: this.user, signal: controller.signal };
    try {
      const result = await this.#onTask(input);
      const text = typeof result === "string" ? result.trim() : "";
      if (!text) return;
      if (this.#ending || this.status === "ended") {
        await this.#reportUndelivered({ taskId, request: finalRequest, result: text, reason: "call_ended" });
        return;
      }
      await this.#deliverText(text, taskId);
    } catch (error) {
      if (!this.#ending) {
        const fallback = await this.#onTaskError?.(error, input);
        if (typeof fallback === "string" && fallback.trim()) void this.#deliverText(fallback, taskId);
      }
    } finally {
      this.#tasks.delete(taskId);
      this.#setWorking(this.#tasks.size > 0);
    }
  }

  #setWorking(working: boolean): void {
    if (this.#working === working) return;
    this.#working = working;
    this.#line?.keepAwake?.(working);
    this.#emit({ type: "state", callId: this.id, status: this.status, working });
    if (working) this.#clearIdleTimer();
    else this.#resetIdleTimer();
  }

  #handle(): CallHandle {
    return {
      id: this.id,
      adapter: this.adapter ?? "",
      user: this.user,
      status: () => this.status,
      say: (text, taskId) => this.say(text, taskId),
      context: (text, taskId) => this.context(text, taskId),
      instruct: (text) => this.instruct(text),
      transcript: () => [...this.#transcript],
      end: (reason) => this.end(reason),
    };
  }

  // ----- ending -----------------------------------------------------------------------------

  end(reason: CallEndReason = "hangup"): Promise<void> {
    if (this.#ending) return this.#ending;
    this.#ending = this.#finish(reason);
    return this.#ending;
  }

  async #finish(reason: CallEndReason): Promise<void> {
    this.#accumulateLive();
    this.#clearIdleTimer();
    this.#clearReconnectTimer();
    if (this.#pageGoneTimer) clearTimeout(this.#pageGoneTimer);
    if (this.#handoffTimer) clearTimeout(this.#handoffTimer);
    if (this.#cancelTasksOnHangUp) for (const controller of this.#tasks.values()) controller.abort();

    this.#offLine();
    if (this.#line) {
      this.#queue(this.#line.undelivered());
      await this.#line.close().catch((error) => this.#warn(`Could not close the voice line: ${scrubError(error)}`));
    }
    for (const item of this.#pending) {
      await this.#reportUndelivered({
        taskId: item.taskId,
        result: item.text,
        reason: "call_ended",
      });
    }
    this.status = "ended";
    this.#emit({
      type: "ended",
      callId: this.id,
      reason,
      message: END_MESSAGES[reason](this.#connectedSeconds()),
      seconds: this.#connectedSeconds(),
    });
    this.#resolveEnded();
  }

  async #reportUndelivered(input: UndeliveredInput): Promise<void> {
    const key = input.taskId ?? `text:${input.result}`;
    if (this.#reportedUndelivered.has(key)) return;
    this.#reportedUndelivered.add(key);
    await Promise.resolve(this.#onUndelivered?.(input)).catch((error) => this.#warn(`onUndelivered failed: ${scrubError(error)}`));
  }

  // ----- housekeeping -----------------------------------------------------------------------

  #connectedSeconds(): number {
    const since = this.#liveSince;
    const live = this.#liveMs + (since === null ? 0 : Math.max(0, this.#now() - since));
    return Math.max(Math.round(live / 1000), this.#reportedSeconds);
  }

  #accumulateLive(): void {
    if (this.#liveSince !== null) {
      this.#liveMs += Math.max(0, this.#now() - this.#liveSince);
      this.#liveSince = null;
    }
  }

  #resetIdleTimer(): void {
    this.#clearIdleTimer();
    if (this.#ending || this.#working || this.#timings.idleMs <= 0) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (!this.#ending && !this.#working) void this.end("idle");
    }, this.#timings.idleMs);
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
  }

  /** Line errors are warnings the call survives; two codes are expected bookkeeping and stay quiet. */
  #lineError(event: { code?: string; message: string }): void {
    if (event.code && SILENT_LINE_ERROR_CODES.has(event.code)) return;
    this.#warn(event.message);
  }

  #warn(message: string): void {
    const clean = redact(message, this.secrets).slice(0, 300);
    if (!clean) return;
    this.#emit({ type: "error", callId: this.id, message: clean });
  }

  attachListener(): void {
    this.listenerCount += 1;
    if (this.#pageGoneTimer) {
      clearTimeout(this.#pageGoneTimer);
      this.#pageGoneTimer = undefined;
    }
  }

  detachListener(): void {
    this.listenerCount = Math.max(0, this.listenerCount - 1);
    if (this.listenerCount > 0 || this.#ending || this.#timings.pageGoneMs <= 0 || this.#pageGoneTimer) return;
    this.#pageGoneTimer = setTimeout(() => {
      this.#pageGoneTimer = undefined;
      if (this.listenerCount === 0 && !this.#ending) void this.end("page_gone");
    }, this.#timings.pageGoneMs);
    this.#pageGoneTimer.unref?.();
  }
}

const SILENT_LINE_ERROR_CODES: ReadonlySet<string> = new Set(["context_injection_incomplete", "FUNCTION_CALL_CANCELLED"]);

function toSpoken(line: TranscriptLine): { role: "user" | "assistant"; text: string } {
  return { role: line.speaker, text: line.text };
}

const END_MESSAGES: Record<CallEndReason, (seconds: number) => string> = {
  hangup: () => "Ended by you.",
  idle: (s) => `Ended after ${Math.round(s)} seconds of quiet.`,
  page_gone: () => "Ended after the browser disconnected.",
  server_stop: () => "Ended by the server.",
  reconnect_failed: () => "Ended because the voice line could not reconnect.",
  line_closed: () => "The voice line closed.",
  adapter_error: () => "Ended after the voice provider failed.",
};

export function createCallSession<User = unknown>(options: CallSessionOptions<User>): CallSession<User> {
  return new CallSessionImpl(options);
}
