/**
 * Adapter contract and shared event types. Adapters translate between a provider
 * and these shapes; the call session never talks to a provider directly.
 */

/** Sample rate of the PCM16 audio the browser relay carries, in both directions. */
export const RELAY_SAMPLE_RATE = 24_000;

export type SpokenLine = { role: "user" | "assistant"; text: string };

/** A reply the server wants spoken, optionally tied to the task it answers. */
export interface PendingSpeech {
  readonly text: string;
  readonly taskId?: string;
}

/** `accepted`: the provider took it. `refused`: it said no. `unknown`: the line went first. */
export type Delivery = "accepted" | "refused" | "unknown";

export interface VoiceCapabilities {
  /** `native`: the provider pauses itself. `reopen`: the adapter closes and reopens the line. `none`. */
  readonly standby: "native" | "reopen" | "none";
  /** The provider takes facts the user never hears. */
  readonly silentContext: boolean;
  /** The server can make the provider speak mid-call. */
  readonly serverSpeech: boolean;
  /** The provider passes the user's words along with a hand-off. */
  readonly taskRequest: boolean;
}

/** What the app supplies per call. `native` is read only by the chosen adapter. */
export interface VoiceSession<Native = unknown> {
  readonly instructions: string;
  readonly history: readonly SpokenLine[];
  readonly native?: Native;
}

export type LineConnect =
  | { readonly kind: "webrtc"; readonly answer: string }
  | { readonly kind: "relay" }
  | { readonly kind: "none" };

export type RelaySignal = "interrupted";

/** Present only when the server carries the audio between browser and provider. */
export interface MediaRelay {
  sendAudio(chunk: Uint8Array): void;
  onAudio(listener: (chunk: Uint8Array) => void): () => void;
  onSignal(listener: (signal: RelaySignal) => void): () => void;
}

export type VoiceEvent = { readonly id?: string; readonly raw?: unknown } & (
  | { readonly type: "started" }
  | { readonly type: "heard"; readonly delta: string; readonly complete?: boolean; readonly at?: number }
  | { readonly type: "said"; readonly delta: string; readonly complete?: boolean; readonly at?: number }
  | { readonly type: "interrupted" }
  | { readonly type: "task"; readonly taskId: string; readonly request?: string }
  | { readonly type: "usage"; readonly seconds: number }
  | { readonly type: "standby" }
  | { readonly type: "awake" }
  | { readonly type: "error"; readonly message: string; readonly code?: string }
  | { readonly type: "closed"; readonly reason?: string; readonly seconds?: number }
);

export type VoiceEventType = VoiceEvent["type"];

export interface OpenCallInput<Native = unknown> {
  readonly session: VoiceSession<Native>;
  /** Everything said so far, including this call's transcript on a reconnect. */
  readonly history: readonly SpokenLine[];
  /** SDP offer from the browser when the adapter declared `media: "webrtc"`. */
  readonly offer?: string;
  /** Replies the provider did not accept before the last line closed. Speak these first. */
  readonly openingSpeech: readonly PendingSpeech[];
  /** True when this open replaces a dropped line rather than starting the call. */
  readonly reconnecting: boolean;
  /** False when the app turned standby off: the adapter must keep the line open and awake. */
  readonly standby: boolean;
}

export interface CallLine {
  readonly id: string;
  readonly connect: LineConnect;
  readonly media?: MediaRelay;
  onEvent(listener: (event: VoiceEvent) => void): () => void;
  say(text: string, taskId?: string): Promise<Delivery>;
  /** Facts to know silently. */
  context?(text: string, taskId?: string): void;
  /** Behaviour to change. */
  instruct?(text: string): void;
  /** Ask an adapter that sleeps on its own to hold the line while work runs. */
  keepAwake?(held: boolean): void;
  /** Replies sent but never accepted or refused. Replayed after a reconnect. */
  undelivered(): readonly PendingSpeech[];
  close(): Promise<void>;
}

export interface VoiceAdapter<Name extends string = string, Native = unknown> {
  readonly name: Name;
  /** `server`: the server holds the control connection. `browser`: the server only issues a credential. */
  readonly mode: "server" | "browser";
  /** `webrtc`: the browser talks to the provider directly. `relay`: audio passes through the server. `none`. */
  readonly media: "webrtc" | "relay" | "none";
  readonly capabilities: VoiceCapabilities;
  /** Check the session and throw VoiceValidationError before any network call. */
  validate?(session: VoiceSession<Native>): void;
  open(input: OpenCallInput<Native>): Promise<CallLine>;
}

export type CallStatus = "connecting" | "live" | "standby" | "reconnecting" | "ended";

export type CallEndReason =
  | "hangup"
  | "idle"
  | "page_gone"
  | "server_stop"
  | "reconnect_failed"
  | "line_closed"
  | "adapter_error";

export type ReconnectReason = "dropped" | "limit" | "wake";

export interface TranscriptLine {
  readonly id: string;
  readonly speaker: "user" | "assistant";
  readonly text: string;
  readonly at: number;
}

export interface CallSnapshot {
  readonly callId: string;
  readonly adapter: string;
  readonly status: CallStatus;
  readonly working: boolean;
  readonly startedAt: number;
  readonly transcript: readonly TranscriptLine[];
  readonly warning: string | null;
}

export type CallEvent =
  | { readonly type: "snapshot"; readonly call: CallSnapshot }
  | { readonly type: "state"; readonly callId: string; readonly status: CallStatus; readonly working: boolean }
  | {
      readonly type: "redial";
      readonly callId: string;
      readonly reason: ReconnectReason;
      readonly attempt: number;
    }
  | { readonly type: "caption"; readonly callId: string; readonly line: TranscriptLine }
  | { readonly type: "usage"; readonly callId: string; readonly seconds: number }
  | { readonly type: "warning"; readonly callId: string; readonly message: string }
  | { readonly type: "error"; readonly callId: string; readonly message: string; readonly code?: string }
  | {
      readonly type: "ended";
      readonly callId: string;
      readonly reason: CallEndReason;
      readonly message: string;
      readonly seconds: number;
    };
