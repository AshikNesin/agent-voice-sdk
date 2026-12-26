import type { BrowserAdapter } from "../browser/types.ts";

/**
 * Browser half of the fake adapter. No microphone is opened and nothing is played,
 * so an app can exercise its call UI without a key, a mic or a bill.
 */
export function fakeClient(name = "fake"): BrowserAdapter<string> {
  return {
    name,
    media: "none",
    async connect() {
      return { close() {} };
    },
  };
}

/** The name the browser's fake client answers to. The server fake can be renamed to match. */
export const FAKE_CLIENT_NAME = "fake";
