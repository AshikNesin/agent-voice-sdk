import type { BrowserConnect } from "../wire.ts";
import type { CallStatus, TranscriptLine } from "../types.ts";

export type BrowserCallStatus = "idle" | "connecting" | "listening" | "speaking" | "working" | "standby" | "reconnecting";

export interface BrowserMediaContext {
  readonly stream: MediaStream;
  isMuted(): boolean;
  /** Sampled roughly every 50 ms; do not re-render a page from here more than you must. */
  onLevels(levels: { mic: number; bot: number }): void;
  onMeters?(meters: { mic: AnalyserNode | null; bot: AnalyserNode | null }): void;
  onInterrupted(): void;
  /** The media path failed on its own; the call should reconnect. */
  onClosed(): void;
  readonly createSocket?: (url: string) => WebSocket;
  readonly createContext?: () => AudioContext;
}

export interface BrowserMedia {
  close(): void;
}

/** The browser half of a provider: it turns the server's `connect` into live audio. */
export interface BrowserAdapter<Name extends string = string> {
  readonly name: Name;
  readonly media: "webrtc" | "relay" | "none";
  /** Build what the server needs to open the line: an SDP offer. */
  prepare?(stream: MediaStream): Promise<unknown>;
  connect(connect: BrowserConnect, ctx: BrowserMediaContext, prepared: unknown): Promise<BrowserMedia>;
}

export interface VoiceCallError {
  readonly code: string;
  readonly message: string;
}

export interface VoiceCallState {
  readonly status: BrowserCallStatus;
  readonly callId: string | null;
  readonly adapter: string | null;
  readonly muted: boolean;
  readonly transcript: readonly TranscriptLine[];
  readonly error: VoiceCallError | null;
  readonly warning: string | null;
  readonly startedAt: number | null;
}

export type Unsubscribe = () => void;

export interface VoiceCall {
  getState(): VoiceCallState;
  subscribe(listener: () => void): Unsubscribe;
  start(options?: { adapter?: string; replaceCurrent?: boolean }): Promise<void>;
  end(): Promise<void>;
  setMute(muted: boolean): void;
  toggleMute(): void;
  /** Latest microphone and playback levels, 0–1. Read on demand, e.g. from an animation frame. */
  getLevels(): { mic: number; bot: number };
  /** Analysers for drawing a waveform. Null when no call is up. */
  getMeters(): { mic: AnalyserNode | null; bot: AnalyserNode | null };
}

export interface VoiceCallOptions {
  /** The handler's endpoint, e.g. `/api/voice`. */
  readonly endpoint: string;
  readonly adapters: readonly BrowserAdapter[];
  readonly fetch?: typeof globalThis.fetch;
  readonly createSocket?: (url: string) => WebSocket;
  readonly createContext?: () => AudioContext;
  readonly redialBackoffMs?: readonly number[];
  /** Stop the call when the event stream is lost for this long. Default 30 s. */
  readonly streamLostMs?: number;
}

export const DEFAULT_REDIAL_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

/** Playback above this RMS level counts as the agent speaking. */
export const SPEAKING_LEVEL = 0.015;

export type ServerStatus = CallStatus;
