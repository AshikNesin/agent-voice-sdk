import type { LineConnect } from "./types.ts";

/** What the browser sends to start a call. */
export interface StartBody {
  readonly adapter?: string;
  /** SDP offer, when only one browser adapter uses WebRTC. */
  readonly offer?: string;
  /** SDP offers per adapter name, when several browser adapters use WebRTC. */
  readonly offers?: Readonly<Record<string, string>>;
  /** End the caller's current call first. */
  readonly replaceCurrent?: boolean;
}

export type BrowserConnect =
  | { readonly kind: "webrtc"; readonly answer: string }
  | { readonly kind: "relay"; readonly url: string }
  | { readonly kind: "none" };

export function toBrowserConnect(connect: LineConnect, relayUrl?: (ticket: string) => string, ticket?: string): BrowserConnect {
  switch (connect.kind) {
    case "webrtc":
      return { kind: "webrtc", answer: connect.answer };
    case "relay":
      if (!relayUrl || !ticket) throw new Error("Relay adapter used without a relay attached to the server.");
      return { kind: "relay", url: relayUrl(ticket) };
    case "none":
      return { kind: "none" };
  }
}

export interface StartResult {
  readonly callId: string;
  readonly adapter: string;
  readonly status: "live";
  readonly connect: BrowserConnect;
  readonly startedAt: number;
}

export interface RedialBody {
  readonly callId: string;
  readonly offer?: string;
  readonly reason?: "wake";
}

export interface RedialResult {
  readonly callId: string;
  readonly adapter: string;
  readonly connect: BrowserConnect;
}

export interface HangUpBody {
  readonly callId?: string;
}

export interface HangUpResult {
  readonly ended: boolean;
  readonly callId: string | null;
}

export interface VoiceConfig {
  readonly adapters: readonly string[];
  readonly defaultAdapter: string;
  readonly media: Readonly<Record<string, "webrtc" | "relay" | "none">>;
}

export interface VoiceHttpError {
  readonly error: { readonly code: string; readonly message: string; readonly adapter?: string };
}
