import { randomUUID } from "node:crypto";
import { VoiceAdapterError, VoiceValidationError, redact, scrubRaw } from "../errors.ts";
import { createEmitter } from "../emitter.ts";
import type { CallLine, Delivery, LineConnect, MediaRelay, OpenCallInput, PendingSpeech, VoiceAdapter, VoiceCapabilities, VoiceEvent } from "../types.ts";

/**
 * A scripted, in-memory adapter. It makes no network calls, needs no key, and lets a test
 * drive every situation a real provider produces: speech, hand-offs, drops, standby, refusals.
 */
export type FakeStep =
  | { readonly say: string; readonly delayMs?: number }
  | { readonly hear: string; readonly delayMs?: number }
  | { readonly task: true; readonly request?: string; readonly delayMs?: number }
  | { readonly drop: true; readonly reason?: string; readonly delayMs?: number }
  | { readonly interrupt: true; readonly delayMs?: number }
  | { readonly standby: true; readonly delayMs?: number }
  | { readonly awake: true; readonly delayMs?: number }
  | { readonly refuse: true; readonly delayMs?: number }
  | { readonly close: true; readonly delayMs?: number }
  | { readonly wait: number };

export interface FakeAdapterOptions {
  readonly name?: string;
  /** `relay` exercises the server audio path; `none` needs no microphone in the browser. */
  readonly media?: "relay" | "none";
  readonly capabilities?: Partial<VoiceCapabilities>;
  /** Played each time a line opens. Steps can also be sent by hand through `controller`. */
  readonly script?: readonly FakeStep[];
  /** Hold acknowledgements so `say()` stays pending until the line closes or `releaseAcks()`. */
  readonly holdAcks?: boolean;
  /** Fail every open with `bad_key`, as a rejected provider key would. */
  readonly rejectKey?: boolean;
}

/** Direct control over the fake line, for tests that do not want a script. */
export interface FakeController {
  readonly lines: FakeLineState[];
  /** The current line, if open. */
  current(): FakeLineState | null;
  emit(event: VoiceEvent): void;
  hear(text: string): void;
  say(text: string): void;
  task(request?: string, taskId?: string): void;
  interrupt(): void;
  drop(reason?: string): void;
  standby(): void;
  awake(): void;
  close(reason?: string, seconds?: number): void;
  refuseNextSay(): void;
  holdAcks(): void;
  releaseAcks(): void;
  /** Run a script against the current line. */
  play(script: readonly FakeStep[]): Promise<void>;
}

export interface FakeLineState {
  readonly id: string;
  readonly input: OpenCallInput;
  readonly connect: LineConnect;
  readonly said: PendingSpeech[];
  readonly contexts: string[];
  readonly instructed: string[];
  audioIn: number;
  audioOut: number;
  readonly signals: string[];
  readonly events: VoiceEvent[];
  closed: boolean;
}

export interface FakeAdapter extends VoiceAdapter<"fake" | (string & {}), unknown> {
  readonly controller: FakeController;
}

export const FAKE_CAPABILITIES: VoiceCapabilities = {
  standby: "native",
  silentContext: true,
  serverSpeech: true,
  taskRequest: true,
};

class FakeLine {
  readonly state: FakeLineState;
  #emitter = createEmitter();
  #audioListeners = new Set<(chunk: Uint8Array) => void>();
  #signalListeners = new Set<(signal: "interrupted") => void>();
  #held = new Map<string, { resolve: (d: Delivery) => void; item: PendingSpeech }>();
  #refused: PendingSpeech[] = [];
  #lost: PendingSpeech[] = [];
  #spoken: string[] = [];
  #holdAcks: boolean;
  #refuseNext = false;

  readonly input: OpenCallInput;
  readonly #options: FakeAdapterOptions;

  constructor(input: OpenCallInput, options: FakeAdapterOptions) {
    this.input = input;
    this.#options = options;
    this.#holdAcks = options.holdAcks ?? false;
    this.state = {
      id: randomUUID(),
      input,
      connect: options.media === "relay" ? { kind: "relay" } : { kind: "none" },
      said: [],
      contexts: [],
      instructed: [],
      audioIn: 0,
      audioOut: 0,
      signals: [],
      events: [],
      closed: false,
    };
  }

  emit = (event: VoiceEvent): void => {
    if (this.state.closed && event.type !== "closed") return;
    const full: VoiceEvent = { id: randomUUID(), ...event };
    this.state.events.push(full);
    if (full.type === "error") this.#emitter.emit({ ...full, message: redact(full.message), raw: scrubRaw(full.raw, []) });
    else this.#emitter.emit(full);
  };

  get media(): MediaRelay | undefined {
    if (this.#options.media !== "relay") return undefined;
    return {
      sendAudio: (chunk) => {
        this.state.audioIn += chunk.byteLength;
      },
      onAudio: (listener) => {
        this.#audioListeners.add(listener);
        return () => void this.#audioListeners.delete(listener);
      },
      onSignal: (listener) => {
        this.#signalListeners.add(listener);
        return () => void this.#signalListeners.delete(listener);
      },
    };
  }

  /** Test helper: push provider audio and an interruption through the relay. */
  pushAudio(chunk = new Uint8Array(480)): void {
    this.state.audioOut += chunk.byteLength;
    for (const listener of [...this.#audioListeners]) listener(chunk);
  }

  say(text: string, taskId?: string): Promise<Delivery> {
    if (this.state.closed) return Promise.resolve("unknown");
    this.state.said.push({ text, taskId });
    if (this.#refuseNext) {
      this.#refuseNext = false;
      this.#refused.push({ text, taskId });
      this.emit({ type: "error", message: "Injection refused", code: "INJECTION_REFUSED" });
      return Promise.resolve("refused");
    }
    const item: PendingSpeech = { text, taskId };
    if (!this.#holdAcks) {
      this.#spoken.push(text);
      this.spoken(text);
      return Promise.resolve("accepted");
    }
    return new Promise((resolve) => {
      this.#held.set(text, { resolve, item });
    });
  }

  context(text: string): void {
    if (!this.state.closed) this.state.contexts.push(text);
  }

  instruct(text: string): void {
    if (!this.state.closed) this.state.instructed.push(text);
  }

  undelivered(): readonly PendingSpeech[] {
    return [...this.#refused, ...this.#lost, ...[...this.#held.values()].map((h) => h.item).filter((h) => !this.#spoken.includes(h.text))];
  }

  releaseAcks(): void {
    this.#holdAcks = false;
    this.release(true);
  }

  holdAcks(): void {
    this.#holdAcks = true;
  }

  refuseNextSay(): void {
    this.#refuseNext = true;
  }

  interrupt(): void {
    this.state.signals.push("interrupted");
    for (const listener of [...this.#signalListeners]) listener("interrupted");
    this.emit({ type: "interrupted" });
  }

  /** The provider goes away: a `closed` event, after which pending says resolve unknown. */
  drop(reason?: string, seconds?: number): void {
    if (this.state.closed) return;
    this.emit({ type: "closed", reason, seconds });
    this.release(false);
  }

  /** The server hangs up: silent, the caller already knows. */
  close(): Promise<void> {
    this.release(false);
    return Promise.resolve();
  }

  /** Resolve held replies. `accepted` marks them spoken; otherwise they stay undelivered. */
  private release(accepted: boolean): void {
    this.state.closed = !accepted || this.state.closed;
    for (const [text, held] of this.#held) {
      if (accepted) {
        this.#spoken.push(text);
        this.spoken(text);
      } else this.#lost.push(held.item);
      held.resolve(accepted ? "accepted" : "unknown");
    }
    this.#held.clear();
  }

  /** Like a real provider, accepted speech comes back as an assistant transcript. */
  private spoken(text: string): void {
    this.emit({ type: "said", delta: text });
  }

  toLine(): CallLine {
    return {
      id: this.state.id,
      connect: this.state.connect,
      ...(this.media ? { media: this.media } : {}),
      onEvent: (listener) => this.#emitter.onEvent(listener),
      say: (text, taskId) => this.say(text, taskId),
      context: (text) => this.context(text),
      instruct: (text) => this.instruct(text),
      undelivered: () => this.undelivered(),
      close: () => this.close(),
    };
  }
}

export function fakeAdapter(options: FakeAdapterOptions = {}): FakeAdapter {
  const name = options.name ?? "fake";
  const lines: FakeLine[] = [];
  let script: readonly FakeStep[] = options.script ?? [];

  const current = () => lines.find((l) => !l.state.closed) ?? null;

  async function play(steps: readonly FakeStep[]): Promise<void> {
    for (const step of steps) {
      const delay = "delayMs" in step ? step.delayMs : undefined;
      if (delay && delay > 0) await sleep(delay);
      const line = current();
      if (!line) return;
      if ("wait" in step) await sleep(step.wait);
      else if ("say" in step) line.emit({ type: "said", delta: step.say });
      else if ("hear" in step) line.emit({ type: "heard", delta: step.hear });
      else if ("task" in step) line.emit({ type: "task", taskId: randomUUID(), ...(step.request ? { request: step.request } : {}) });
      else if ("drop" in step) line.drop(step.reason);
      else if ("interrupt" in step) line.interrupt();
      else if ("standby" in step) line.emit({ type: "standby" });
      else if ("awake" in step) line.emit({ type: "awake" });
      else if ("refuse" in step) line.refuseNextSay();
      else if ("close" in step) line.drop("provider_closed");
    }
  }

  return {
    name,
    mode: "server",
    media: options.media ?? "none",
    capabilities: { ...FAKE_CAPABILITIES, ...options.capabilities },
    validate(session) {
      const native = session.native as Record<string, unknown> | undefined;
      if (native && Object.keys(native).length > 0) {
        throw new VoiceValidationError(`fake: takes no session options; got "${Object.keys(native)[0]}".`, "native");
      }
    },
    async open(input) {
      if (options.rejectKey) {
        throw new VoiceAdapterError({ adapter: name, code: "bad_key", message: "The fake provider rejected the key." });
      }
      const line = new FakeLine(input, options);
      lines.push(line);
      for (const item of input.openingSpeech) void line.say(item.text, item.taskId);
      line.emit({ type: "started" });
      if (script.length > 0) void play(script);
      return line.toLine();
    },
    controller: {
      get lines() {
        return lines.map((l) => l.state);
      },
      current() {
        return current()?.state ?? null;
      },
      emit: (event) => current()?.emit(event),
      hear: (text) => current()?.emit({ type: "heard", delta: text }),
      say: (text) => current()?.emit({ type: "said", delta: text }),
      task: (request, taskId) => current()?.emit({ type: "task", taskId: taskId ?? randomUUID(), ...(request ? { request } : {}) }),
      interrupt: () => current()?.interrupt(),
      drop: (reason) => current()?.drop(reason ?? "dropped"),
      close: (reason, seconds) => current()?.drop(reason ?? "provider_closed", seconds),
      standby: () => current()?.emit({ type: "standby" }),
      awake: () => current()?.emit({ type: "awake" }),
      refuseNextSay: () => current()?.refuseNextSay(),
      holdAcks: () => current()?.holdAcks(),
      releaseAcks: () => current()?.releaseAcks(),
      play,
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
