import { useMemo, useSyncExternalStore } from "react";
import { createVoiceCall } from "./browser/client.ts";
import type { BrowserAdapter, VoiceCall, VoiceCallOptions, VoiceCallState } from "./browser/types.ts";

export type UseVoiceAgentOptions = Omit<VoiceCallOptions, "adapters"> & {
  /** Pass a module-level array so the hook keeps one controller across renders. */
  readonly adapters: readonly BrowserAdapter[];
};

export type VoiceAgent = VoiceCallState & Pick<VoiceCall, "start" | "end" | "toggleMute" | "setMute" | "getLevels" | "getMeters">;

/**
 * `status` is one of idle, connecting, listening, speaking, working, standby or reconnecting.
 * Levels are read with `getLevels()` on demand, never pushed into React state.
 *
 * ```tsx
 * const call = useVoiceAgent({ endpoint: "/api/voice", adapters });
 * ```
 */
export function useVoiceAgent(options: UseVoiceAgentOptions): VoiceAgent {
  const { endpoint, adapters, ...rest } = options;
  const call = useMemo(
    () => createVoiceCall({ endpoint, adapters, ...rest }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [endpoint, adapters],
  );
  const state = useSyncExternalStore(call.subscribe, call.getState, call.getState);
  return useMemo(
    () => ({
      ...state,
      start: call.start,
      end: call.end,
      toggleMute: call.toggleMute,
      setMute: call.setMute,
      getLevels: call.getLevels,
      getMeters: call.getMeters,
    }),
    [state, call],
  );
}

export type { VoiceCall, VoiceCallState, VoiceCallError, BrowserCallStatus, BrowserAdapter } from "./browser/types.ts";
export { createVoiceCall } from "./browser/client.ts";
