import { attachLevelMonitor } from "../browser/ducking.ts";
import { closePeer, preparePeer, type PreparedPeer } from "../browser/media.ts";
import type { BrowserAdapter, BrowserMedia, BrowserMediaContext } from "../browser/types.ts";

export type { PreparedPeer };

export interface OpenAiLiveClientOptions {
  readonly createContext?: () => AudioContext;
}

/**
 * Browser half of GPT-Live. Audio goes straight from the page to OpenAI over WebRTC;
 * the server only supplies the SDP answer. Remote playback ducks when the user talks.
 */
export function openaiLiveClient(options: OpenAiLiveClientOptions = {}): BrowserAdapter<"openai"> {
  return {
    name: "openai",
    media: "webrtc",
    prepare: (stream) => preparePeer(stream, false),
    async connect(connect, ctx, prepared) {
      if (connect.kind !== "webrtc") throw new Error("The openai browser adapter needs an SDP answer.");
      const { pc } = prepared as PreparedPeer;
      const audio = new Audio();
      audio.autoplay = true;
      let stopMonitor: (() => void) | null = null;
      let closedByUs = false;

      pc.ontrack = (event) => {
        const [remote] = event.streams;
        if (!remote) return;
        audio.srcObject = remote;
        stopMonitor?.();
        stopMonitor = attachLevelMonitor({
          ...(options.createContext ? { createContext: options.createContext } : {}),
          micStream: ctx.stream,
          remoteStream: remote,
          audio,
          isMuted: ctx.isMuted,
          onLevels: ctx.onLevels,
          onMeters: ctx.onMeters,
        });
        void audio.play().catch(() => {});
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed" && !closedByUs) ctx.onClosed();
      };
      await pc.setRemoteDescription({ type: "answer", sdp: connect.answer });
      const media: BrowserMedia = {
        close() {
          closedByUs = true;
          stopMonitor?.();
          audio.pause();
          audio.srcObject = null;
          closePeer(pc);
        },
      };
      return media;
    },
  };
}

export { closePeer };
export type { BrowserMediaContext };
