import { openRelayMedia } from "../browser/relay-media.ts";
import type { BrowserAdapter } from "../browser/types.ts";

/**
 * Browser half of Deepgram. The microphone goes to the server relay as PCM over a
 * one-ticket WebSocket, and Deepgram's audio comes back the same way.
 */
export function deepgramClient(): BrowserAdapter<"deepgram"> {
  return {
    name: "deepgram",
    media: "relay",
    async connect(connect, ctx) {
      if (connect.kind !== "relay") throw new Error("The deepgram browser adapter needs a relay ticket.");
      return openRelayMedia({ url: connect.url }, ctx);
    },
  };
}
