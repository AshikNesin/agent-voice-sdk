import { redact } from "./errors.ts";

const MAX_APPEND_BYTES = 500;
const MAX_HISTORY_LINES = 64;
const MAX_HISTORY_BYTES = 16_000;
const ELLIPSIS = "…";

export function clampUtf8(text: string, maxBytes = MAX_APPEND_BYTES): string {
  const clean = text.trim();
  if (!clean) return "";
  const bytes = new TextEncoder().encode(clean);
  if (bytes.length <= maxBytes) return clean;
  const budget = Math.max(0, maxBytes - ELLIPSIS.length);
  let out = "";
  let used = 0;
  for (const ch of clean) {
    const size = ch.codePointAt(0)! > 0xffff ? 4 : new TextEncoder().encode(ch).length;
    if (used + size > budget) break;
    out += ch;
    used += size;
  }
  return out.trimEnd() + ELLIPSIS;
}

/** Trim, remove secrets and clip to a length a voice model will accept in one go. */
export function spokenText(text: string): string {
  return clampUtf8(redact(text));
}

/** Keep the most recent user/assistant lines within a byte budget, oldest first. */
export function recentHistory(
  lines: readonly { role: "user" | "assistant"; text: string }[],
  limit = MAX_HISTORY_LINES,
  maxBytes = MAX_HISTORY_BYTES,
): { role: "user" | "assistant"; text: string }[] {
  const picked: { role: "user" | "assistant"; text: string }[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0 && picked.length < limit; i--) {
    const item = lines[i]!;
    const text = redact(item.text).trim().slice(0, 1_200);
    if (!text) continue;
    const size = text.length;
    if (bytes + size > maxBytes && picked.length > 0) break;
    picked.push({ role: item.role, text });
    bytes += size;
  }
  return picked.reverse();
}

/** Split a long answer: the first paragraph is spoken, the rest is left to the app. */
export function splitSpoken(text: string): { spoken: string; hasMore: boolean } {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const match = /\n[ \t]*\n/.exec(normalized);
  if (!match) return { spoken: normalized, hasMore: false };
  return {
    spoken: normalized.slice(0, match.index).trim(),
    hasMore: normalized.slice(match.index + match[0].length).trim().length > 0,
  };
}

export function redialDirective(pending: readonly { text: string }[]): string | undefined {
  const lines = pending.map((p) => spokenText(p.text)).filter((t) => t.length > 0);
  if (lines.length === 0) return undefined;
  return `The voice line just reconnected. Do not greet again. Start speaking right away and tell the user, in your own natural words:\n${lines.join("\n")}`;
}

export function formatSeconds(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) return `${whole}s`;
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return secs === 0 ? `${mins} min` : `${mins}m ${secs}s`;
}
