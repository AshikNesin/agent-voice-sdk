import { EventEmitter } from "node:events";
import { WebSocket, type RawData } from "ws";
import type { CallLine, MediaRelay, OpenCallInput, VoiceAdapter, VoiceCapabilities, VoiceEvent } from "../../src/types.ts";
import type { LiveSocket } from "../../src/adapters/openai.ts";
import type { MediaSocket } from "../../src/adapters/deepgram.ts";

/** A WebSocket stand-in that a test drives by hand. */
export class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  readonly sent: Array<{ data: string | Buffer; binary: boolean }> = [];
  closed = false;
  closeReason: string | null = null;

  readonly url: string;
  readonly headers: Record<string, string>;

  constructor(url: string, headers: Record<string, string>) {
    super();
    this.url = url;
    this.headers = headers;
  }

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  receiveText(payload: unknown): void {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    this.emit("message", Buffer.from(text, "utf8"), false);
  }

  receiveBinary(chunk: Uint8Array): void {
    this.emit("message", Buffer.from(chunk), true);
  }

  send(data: string | Buffer, options?: { binary?: boolean }): void {
    this.sent.push({ data, binary: options?.binary ?? false });
    // Answer a GPT-Live close the way OpenAI does, so a server close never waits on its timeout.
    if (typeof data === "string" && data.includes('"session.close"')) {
      queueMicrotask(() => this.receiveText({ type: "session.closed", event_id: "ev_closed", reason: "close_requested" }));
    }
  }

  sentJson(): Record<string, any>[] {
    return this.sent.filter((s) => typeof s.data === "string").map((s) => JSON.parse(s.data as string));
  }

  sentBinaryBytes(): number {
    return this.sent.filter((s) => s.binary).reduce((sum, s) => sum + (s.data as Buffer).length, 0);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason));
  }

  /** Closes from the provider's side, as a dropped line would. */
  drop(code = 1006, reason = ""): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason));
  }
}

export function asLiveSocket(socket: FakeSocket): LiveSocket {
  return socket as unknown as LiveSocket;
}

export function asMediaSocket(socket: FakeSocket): MediaSocket {
  return socket as unknown as MediaSocket;
}

export function pcm(seconds = 0.02, sampleRate = 24_000, amplitude = 0): Uint8Array {
  const samples = Math.floor(seconds * sampleRate);
  const out = new Uint8Array(samples * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, Math.round(amplitude * 32767 * Math.sin(i / 3)), true);
  return out;
}

/** What each adapter harness offers the shared suite. */
export interface Drive {
  heard(text: string): void;
  said(text: string): void;
  /** The provider hands work off. `taskId` is the provider's own id when it has one. */
  task(request?: string, taskId?: string): void;
  /** The provider closes the line on its own. */
  close(reason?: string, seconds?: number): void;
  standby?(): void;
  awake?(): void;
  /** Make the provider refuse the next `say()`. */
  refuseNext?(): void;
  /** Acknowledge the oldest pending `say()` when the provider confirms injections. */
  acknowledge?(): void;
  /** Provider audio pushed to the browser (relay adapters). */
  pushAudio?(chunk: Uint8Array): void;
  /** The user starts talking over the agent. */
  interrupt?(): void;
  /** An error event from the provider carrying the key, to check redaction. */
  leakKey?(): void;
}

export interface Harness {
  readonly adapter: VoiceAdapter;
  readonly capabilities: VoiceCapabilities;
  readonly media: VoiceAdapter["media"];
  readonly apiKey: string;
  /** A `native` the adapter must reject. */
  readonly badNative: Record<string, unknown>;
  open(input?: Partial<OpenCallInput>): Promise<{ line: CallLine; events: VoiceEvent[] }>;
  readonly drive: Drive;
  /** Reject the key at the provider and try to open. */
  openWithRejectedKey(): Promise<{ error: unknown }>;
}

export const KEY = "sk-test-secret-key-9999";

export function baseInput(overrides: Partial<OpenCallInput<any>> = {}): OpenCallInput<any> {
  return {
    session: { instructions: "You are Atlas.", history: [{ role: "user", text: "Hi" }] },
    history: [{ role: "user", text: "Hi" }],
    offer: "v=0\r\noffer-sdp",
    openingSpeech: [],
    reconnecting: false,
    standby: true,
    ...overrides,
  };
}

export function mediaOf(line: CallLine): MediaRelay {
  if (!line.media) throw new Error("line has no media");
  return line.media;
}
