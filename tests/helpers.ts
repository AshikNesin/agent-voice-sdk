import { fakeAdapter, type FakeAdapter } from "../src/adapters/fake.ts";
import { createVoiceClient, type VoiceClient } from "../src/client.ts";
import { createCallSession, type CallSession, type SessionTimings } from "../src/session.ts";
import type { CallEvent, VoiceEvent } from "../src/types.ts";

export interface SessionRig {
  readonly adapter: FakeAdapter;
  readonly session: CallSession;
  readonly events: CallEvent[];
  readonly tasks: Array<{ taskId: string; request: string; aborted: boolean }>;
  readonly undelivered: Array<{ taskId?: string; result: string; reason: string }>;
  readonly said: () => string[];
  /** Let pending timers and hand-offs run. */
  settle(ms?: number): Promise<void>;
}

export interface RigOptions {
  timings?: Partial<SessionTimings>;
  standby?: "off" | "on" | { wakeToSpeak: boolean };
  cancelTasksOnHangUp?: boolean;
  holdAcks?: boolean;
  media?: "relay" | "none";
  onTaskResult?: (request: string) => string | void | Promise<string | void>;
  adapters?: FakeAdapter[];
}

export const tick = (ms = 10): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function makeRig(options: RigOptions = {}): SessionRig {
  const adapter = options.adapters?.[0] ?? fakeAdapter({ media: options.media ?? "none", holdAcks: options.holdAcks });
  const client: VoiceClient = createVoiceClient({ adapters: options.adapters ?? [adapter] });
  const events: CallEvent[] = [];
  const tasks: SessionRig["tasks"] = [];
  const undelivered: SessionRig["undelivered"] = [];
  const session = createCallSession({
    client,
    id: "call-1",
    owner: "user-1",
    user: { id: "user-1" },
    session: { instructions: "You are Atlas.", history: [{ role: "assistant", text: "Earlier hello" }] },
    timings: { handoffWaitMs: 5, pageGoneMs: 0, ...options.timings },
    standby: options.standby,
    cancelTasksOnHangUp: options.cancelTasksOnHangUp,
    emit: (event) => events.push(event),
    onTask: async (input) => {
      const entry = { taskId: input.taskId, request: input.request, aborted: false };
      tasks.push(entry);
      input.signal.addEventListener("abort", () => {
        entry.aborted = true;
      });
      return options.onTaskResult ? options.onTaskResult(input.request) : `Done: ${input.request}`;
    },
    onUndelivered: (input) => {
      undelivered.push({ taskId: input.taskId, result: input.result, reason: input.reason });
    },
  });
  return {
    adapter,
    session,
    events,
    tasks,
    undelivered,
    said: () => adapter.controller.lines.flatMap((l) => l.said.map((p) => p.text)),
    settle: (ms = 20) => tick(ms),
  };
}

export function states(events: readonly CallEvent[]): string[] {
  return events.filter((e) => e.type === "state").map((e) => (e as { status: string; working?: boolean }).status);
}

export function lineEvents(rig: SessionRig): VoiceEvent[] {
  return rig.adapter.controller.lines.flatMap((l) => l.events);
}
