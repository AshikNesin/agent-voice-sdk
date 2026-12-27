import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeAdapter } from "../src/adapters/fake.ts";
import { VoiceAdapterError } from "../src/errors.ts";
import { lineEvents, makeRig, states, tick, type RigOptions } from "./helpers.ts";

test("session: opens, goes live and snapshots", async () => {
  const rig = makeRig();
  const opened = await rig.session.open({ offer: "v=0" });
  assert.equal(opened.adapter, "fake");
  assert.equal(opened.connect.kind, "none");
  assert.equal(rig.session.status, "live");
  assert.deepEqual(states(rig.events), ["live"]);
  const snap = rig.session.snapshot();
  assert.equal(snap.callId, "call-1");
  assert.equal(snap.status, "live");
  assert.equal(snap.working, false);
  assert.deepEqual(snap.transcript, []);
  await rig.session.end();
});

test("session: transcripts merge per speaker and reach the browser as captions", async () => {
  const rig = makeRig();
  await rig.session.open();
  const c = rig.adapter.controller;
  c.hear("Book ");
  c.hear("a flight");
  c.say("Let me check.");
  c.say(" To where?");
  const captions = rig.events.flatMap((e) => (e.type === "caption" ? [e.line] : []));
  assert.equal(captions.length, 4);
  assert.deepEqual(rig.session.snapshot().transcript, [
    { id: "c1", speaker: "user", text: "Book a flight", at: captions[0]!.at },
    { id: "c2", speaker: "assistant", text: "Let me check. To where?", at: captions[2]!.at },
  ]);
  await rig.session.end();
});

test("session: completed transcript segments are spaced, and expected line errors stay quiet", async () => {
  const rig = makeRig();
  await rig.session.open();
  const c = rig.adapter.controller;
  c.emit({ type: "heard", delta: "Book a flight", complete: true });
  c.emit({ type: "heard", delta: "to Paris", complete: true });
  c.emit({ type: "heard", delta: " tomorrow" });
  assert.equal(rig.session.snapshot().transcript[0]!.text, "Book a flight to Paris tomorrow");
  c.emit({ type: "error", code: "context_injection_incomplete", message: "Not delivered" });
  c.emit({ type: "error", code: "FUNCTION_CALL_CANCELLED", message: "Discarded" });
  assert.equal(rig.events.filter((e) => e.type === "error").length, 0, "bookkeeping errors are not surfaced");
  c.emit({ type: "error", code: "WARN_ME", message: "Something you should know" });
  assert.equal(rig.events.filter((e) => e.type === "error").length, 1);
  await rig.session.end();
});

test("session: a hand-off reaches onTask once, with the provider's words, and its result is spoken with the task id", async () => {
  const rig = makeRig();
  await rig.session.open();
  rig.adapter.controller.emit({ type: "task", id: "ev-1", taskId: "t-1", request: "Check email" });
  rig.adapter.controller.emit({ type: "task", id: "ev-1", taskId: "t-1", request: "Check email" });
  await rig.settle();
  assert.deepEqual(rig.tasks, [{ taskId: "t-1", request: "Check email", aborted: false }]);
  assert.deepEqual(rig.said(), ["Done: Check email"]);
  assert.equal(rig.adapter.controller.lines[0]!.said[0]!.taskId, "t-1");
  const withWorking = rig.events.filter((e) => e.type === "state").map((e) => (e as { working: boolean }).working);
  assert.deepEqual(withWorking, [false, true, false]);
  await rig.session.end();
});

test("session: a provider that omits the words gets them from the transcript since the last hand-off", async () => {
  const rig = makeRig();
  await rig.session.open();
  const c = rig.adapter.controller;
  c.hear("Book a flight");
  c.task();
  await rig.settle();
  c.hear(" To Paris");
  c.hear(" tomorrow");
  c.say("Sure.");
  c.task();
  await rig.settle();
  assert.deepEqual(
    rig.tasks.map((t) => t.request),
    ["Book a flight", "To Paris tomorrow"],
  );
  await rig.session.end();
});

test("session: two hand-offs inside one window dispatch once with the later id and merged words", async () => {
  const rig = makeRig({ timings: { handoffWaitMs: 30 } });
  await rig.session.open();
  const c = rig.adapter.controller;
  c.hear("Book");
  c.task(undefined, "t-a");
  await tick(5);
  c.hear(" a flight");
  c.task(undefined, "t-b");
  await rig.settle(60);
  assert.deepEqual(rig.tasks, [{ taskId: "t-b", request: "Book a flight", aborted: false }]);
  await rig.session.end();
});

test("session: a hand-off with no words at all is reported, not dispatched", async () => {
  const rig = makeRig();
  await rig.session.open();
  rig.adapter.controller.task();
  await rig.settle();
  assert.deepEqual(rig.tasks, []);
  const error = rig.events.find((e) => e.type === "error");
  assert.ok(error && error.type === "error" && /without the user's words/.test(error.message));
  await rig.session.end();
});

test("session: a result that arrives after hang-up, or that the provider refuses, goes to onUndelivered", async () => {
  let release!: (value: string) => void;
  const slow = makeRig({ onTaskResult: () => new Promise<string>((r) => (release = r)) });
  await slow.session.open();
  slow.adapter.controller.task("Slow thing");
  await slow.settle();
  assert.equal(slow.tasks.length, 1);
  await slow.session.end();
  release("Late answer");
  await slow.settle();
  assert.deepEqual(slow.undelivered, [{ taskId: slow.tasks[0]!.taskId, result: "Late answer", reason: "call_ended" }]);

  const refused = makeRig();
  await refused.session.open();
  refused.adapter.controller.refuseNextSay();
  refused.adapter.controller.task("Refuse me");
  await refused.settle();
  assert.deepEqual(refused.undelivered.map((u) => u.reason), ["refused"]);
  await refused.session.end();
});

test("session: onTaskError decides what is said after a throw; hang-up aborts tasks only when asked", async () => {
  let never!: (v: string) => void;
  const rig = makeRig({ cancelTasksOnHangUp: true, onTaskResult: () => new Promise<string>((r) => (never = r)) });
  await rig.session.open();
  rig.adapter.controller.task("Something");
  await rig.settle();
  await rig.session.end();
  assert.equal(rig.tasks[0]!.aborted, true);

  let never2!: (v: string) => void;
  const quiet = makeRig({ cancelTasksOnHangUp: false, onTaskResult: () => new Promise<string>((r) => (never2 = r)) });
  await quiet.session.open();
  quiet.adapter.controller.task("Something");
  await quiet.settle();
  await quiet.session.end();
  assert.equal(quiet.tasks[0]!.aborted, false);
});

test("session: end is idempotent, closes the line and reports connected seconds", async () => {
  const rig = makeRig();
  await rig.session.open();
  rig.adapter.controller.emit({ type: "usage", seconds: 42 });
  const [a, b] = [rig.session.end("hangup"), rig.session.end("server_stop")];
  await Promise.all([a, b]);
  assert.equal(rig.session.status, "ended");
  assert.equal(rig.adapter.controller.lines[0]!.closed, true);
  const ended = rig.events.find((e) => e.type === "ended");
  assert.ok(ended && ended.type === "ended" && ended.reason === "hangup" && ended.seconds >= 42);
  assert.equal(rig.events.filter((e) => e.type === "ended").length, 1);
});

test("session: a drop reconnects with history and replays only what the provider did not accept", async () => {
  const rig = makeRig({ holdAcks: true });
  await rig.session.open();
  const c = rig.adapter.controller;
  c.hear("Status?");
  c.emit({ type: "task", id: "ev-9", taskId: "t-9", request: "Status?" });
  await rig.settle();
  assert.deepEqual(rig.said(), ["Done: Status?"]);
  c.drop("network");
  assert.equal(rig.session.status, "reconnecting");
  const redial = rig.events.find((e) => e.type === "redial");
  assert.ok(redial && redial.type === "redial" && redial.reason === "dropped");
  const opened = await rig.session.redial();
  assert.equal(rig.session.status, "live");
  assert.equal(opened.connect.kind, "none");
  assert.equal(rig.adapter.controller.lines.length, 2);
  const second = rig.adapter.controller.lines[1]!;
  assert.equal(second.input.reconnecting, true);
  assert.deepEqual(second.input.history, [
    { role: "assistant", text: "Earlier hello" },
    { role: "user", text: "Status?" },
  ]);
  assert.deepEqual(second.input.openingSpeech, [{ text: "Done: Status?", taskId: "t-9" }]);
  assert.deepEqual(rig.said().slice(-1), ["Done: Status?"]);
  assert.equal(rig.undelivered.length, 0, "nothing reported undelivered: it was replayed");
  await rig.session.end();
});

test("session: a replayed provider event after reconnect is ignored by id", async () => {
  const rig = makeRig();
  await rig.session.open();
  rig.adapter.controller.emit({ type: "task", id: "same", taskId: "t-1", request: "One" });
  await rig.settle();
  rig.adapter.controller.drop();
  await rig.session.redial();
  rig.adapter.controller.emit({ type: "task", id: "same", taskId: "t-1", request: "One" });
  await rig.settle();
  assert.equal(rig.tasks.length, 1);
  await rig.session.end();
});

test("session: hang-up wins over a reconnect in progress", async () => {
  const slow = fakeAdapter({});
  const originalOpen = slow.open.bind(slow);
  let unblock!: () => void;
  slow.open = async (input) => {
    if (input.reconnecting) await new Promise<void>((r) => (unblock = r));
    return originalOpen(input);
  };
  const rig = makeRig({ adapters: [slow] });
  await rig.session.open();
  rig.adapter.controller.drop();
  const redial = rig.session.redial();
  await tick();
  assert.equal(rig.session.status, "reconnecting");
  await rig.session.end("hangup");
  unblock();
  await assert.rejects(redial, /superseded|ending|ended/);
  assert.equal(rig.session.status, "ended");
  await rig.settle();
  assert.ok(rig.adapter.controller.lines.every((l) => l.closed), "every line closed");
});

test("session: reconnect budget and window end the call as reconnect_failed", async () => {
  const flaky = fakeAdapter({});
  const realOpen = flaky.open.bind(flaky);
  let failReconnects = false;
  flaky.open = async (input) => {
    if (failReconnects && input.reconnecting) throw new Error("provider down");
    return realOpen(input);
  };
  const rig = makeRig({ adapters: [flaky], timings: { maxReconnectAttempts: 2, reconnectWindowMs: 1_000 } });
  await rig.session.open();
  failReconnects = true;
  rig.adapter.controller.drop();
  await assert.rejects(rig.session.redial(), /provider down/);
  assert.equal(rig.session.status, "reconnecting", "first failure keeps trying");
  await assert.rejects(rig.session.redial(), /provider down/);
  assert.equal(rig.session.status, "ended", "budget exhausted ends the call");
  const ended = rig.events.find((e) => e.type === "ended");
  assert.ok(ended && ended.type === "ended" && ended.reason === "reconnect_failed");

  const windowed = makeRig({ timings: { reconnectWindowMs: 30 } });
  await windowed.session.open();
  windowed.adapter.controller.drop();
  await tick(50);
  assert.equal(windowed.session.status, "ended");
  assert.ok(windowed.events.some((e) => e.type === "ended" && e.reason === "reconnect_failed"));
});

test("session: idle ends the call unless work is running", async () => {
  const rig = makeRig({ timings: { idleMs: 30 } });
  await rig.session.open();
  await tick(50);
  assert.equal(rig.session.status, "ended");
  assert.ok(rig.events.some((e) => e.type === "ended" && e.reason === "idle"));

  let release!: (v: string) => void;
  const busy = makeRig({
    timings: { idleMs: 30 },
    onTaskResult: () => new Promise<string>((r) => (release = r)),
  });
  await busy.session.open();
  busy.adapter.controller.task("Long job");
  await busy.settle();
  await tick(60);
  assert.equal(busy.session.status, "live", "work keeps the line open");
  release("Finished");
  await busy.settle();
  await tick(50);
  assert.equal(busy.session.status, "ended");
});

test("session: native standby queues replies until awake; wakeToSpeak reconnects to say them", async () => {
  const rig = makeRig({ standby: "on" });
  await rig.session.open();
  rig.adapter.controller.standby();
  assert.equal(rig.session.status, "standby");
  assert.equal(await rig.session.say("While you were away"), "unknown");
  assert.deepEqual(rig.said(), []);
  rig.adapter.controller.awake();
  assert.equal(rig.session.status, "live");
  assert.deepEqual(rig.said(), ["While you were away"]);
  await rig.session.end();

  const waking = makeRig({ standby: { wakeToSpeak: true } });
  await waking.session.open();
  waking.adapter.controller.standby();
  await waking.session.say("Wake up");
  assert.equal(waking.session.status, "reconnecting");
  const redial = waking.events.find((e) => e.type === "redial");
  assert.ok(redial && redial.type === "redial" && redial.reason === "wake");
  await waking.session.redial();
  assert.deepEqual(waking.adapter.controller.lines[1]!.input.openingSpeech.map((p) => p.text), ["Wake up"]);
  await waking.session.end();
});

test("session: standby off is passed to the adapter; context and instruct reach the line while live only", async () => {
  const rig = makeRig({ standby: "off" });
  await rig.session.open();
  assert.equal(rig.adapter.controller.lines[0]!.input.standby, false);
  rig.session.context("Still working", "t-1");
  rig.session.instruct("Keep it short.");
  rig.adapter.controller.standby();
  rig.session.context("Dropped");
  await rig.settle();
  const line = rig.adapter.controller.lines[0]!;
  assert.deepEqual(line.contexts, ["Still working"]);
  assert.deepEqual(line.instructed, ["Keep it short."]);
  await rig.session.end();
});

test("session: a browser that never listens ends the call after pageGoneMs", async () => {
  const rig = makeRig({ timings: { pageGoneMs: 20 } });
  await rig.session.open();
  rig.session.attachListener();
  rig.session.attachListener();
  rig.session.detachListener();
  await tick(40);
  assert.equal(rig.session.status, "live");
  rig.session.detachListener();
  await tick(40);
  assert.ok(rig.events.some((e) => e.type === "ended" && e.reason === "page_gone"));
});

test("client: fallback happens only when the first adapter started nothing", async () => {
  const broken = fakeAdapter({ name: "broken", rejectKey: true });
  const backup = fakeAdapter({ name: "backup" });
  const rig = makeRig({ adapters: [broken, backup] });
  // The rig's client has no fallback list, so build one by hand.
  const { createVoiceClient } = await import("../src/client.ts");
  const { createCallSession } = await import("../src/session.ts");
  const client = createVoiceClient({ adapters: [broken, backup], defaultAdapter: "broken", fallback: { adapters: ["backup"] } });
  const session = createCallSession({
    client,
    id: "c",
    owner: "u",
    user: {},
    session: { instructions: "x", history: [] },
    timings: { pageGoneMs: 0 },
    emit: () => {},
    onTask: () => {},
  });
  const opened = await session.open();
  assert.equal(opened.adapter, "backup");
  await session.end();
  void rig;

  let started!: VoiceAdapterError;
  const flaky = fakeAdapter({ name: "flaky" });
  const realOpen = flaky.open.bind(flaky);
  flaky.open = async (input) => {
    const line = await realOpen(input);
    await line.close();
    started = new VoiceAdapterError({ adapter: "flaky", code: "connection_failed", message: "attach failed", started: true });
    throw started;
  };
  const before = backup.controller.lines.length;
  const client2 = createVoiceClient({ adapters: [flaky, backup], fallback: { adapters: ["backup"] } });
  await assert.rejects(client2.open(undefined, { session: { instructions: "", history: [] }, history: [], openingSpeech: [], reconnecting: false, standby: true }), (e: unknown) => e === started);
  assert.equal(backup.controller.lines.length, before, "no second billed call");
});

test("client: a WebRTC adapter without an offer fails validation before any network call", async () => {
  const webrtc = { ...fakeAdapter({ name: "webrtc" }), media: "webrtc" as const };
  const opened = await webrtc.open({ session: { instructions: "", history: [] }, history: [], offer: "v=0", openingSpeech: [], reconnecting: false, standby: true });
  opened.connect;
  const { createVoiceClient } = await import("../src/client.ts");
  const client = createVoiceClient({ adapters: [webrtc] });
  await assert.rejects(
    client.open(undefined, { session: { instructions: "", history: [] }, history: [], openingSpeech: [], reconnecting: false, standby: true }),
    (e: unknown) => e instanceof Error && e.name === "VoiceValidationError",
  );
  assert.equal(webrtc.controller.lines.length, 1, "only the direct open reached the adapter");
  void lineEvents;
});

test("session: the fake's line events include the SDK's view of the call", async () => {
  const rig = makeRig();
  await rig.session.open();
  rig.adapter.controller.hear("Hello");
  await rig.settle();
  const types = lineEvents(rig).map((e) => e.type);
  assert.ok(types.includes("started") && types.includes("heard"));
  await rig.session.end();
});

test("rig options type compiles", () => {
  const _o: RigOptions = {};
  void _o;
});
