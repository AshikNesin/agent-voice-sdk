import type { CallStatus } from "./types.ts";

const NEXT: Record<CallStatus, readonly CallStatus[]> = {
  connecting: ["live", "reconnecting", "ended"],
  live: ["standby", "reconnecting", "ended"],
  standby: ["live", "reconnecting", "ended"],
  reconnecting: ["live", "ended"],
  ended: [],
};

export function canTransition(from: CallStatus, to: CallStatus): boolean {
  return NEXT[from].includes(to);
}

export function reasonFromClose(reason: string | undefined): "dropped" | "limit" {
  const text = (reason ?? "").toLowerCase();
  if (/limit|duration|timeout|length|max/.test(text)) return "limit";
  return "dropped";
}
