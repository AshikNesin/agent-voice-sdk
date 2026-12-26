import { test } from "node:test";
import assert from "node:assert/strict";
import { VoiceAdapterError, VoiceValidationError } from "../../src/errors.ts";
import type { CallLine, VoiceEvent } from "../../src/types.ts";
import { baseInput, pcm, type Harness } from "./harness.ts";

export const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function collect(line: CallLine): VoiceEvent[] {
  const events: VoiceEvent[] = [];
  line.onEvent((event) => events.push(event));
  return events;
}

/**
 * The one suite every adapter runs. A new provider passes this before it ships.
 * Call it from a test file with `adapterSuite("openai", () => buildHarness())`.
 */
export function adapterSuite(name: string, makeHarness: () => Harness | Promise<Harness>): void {
  test(`${name}: declares its contract`, async () => {
    const h = await makeHarness();
    assert.equal(h.adapter.name, name);
    assert.equal(h.adapter.mode, "server");
    assert.equal(h.adapter.media, h.media);
    assert.deepEqual(h.adapter.capabilities, h.capabilities);
    assert.equal(typeof h.adapter.open, "function");
  });

  test(`${name}: rejects a bad session before any network call`, async () => {
    const h = await makeHarness();
    assert.throws(
      () => h.adapter.validate!({ instructions: "x", history: [], native: h.badNative }),
      (error: unknown) => error instanceof VoiceValidationError,
    );
  });

  test(`${name}: opens with the right browser connect and reports started`, async () => {
    const h = await makeHarness();
    const { line, events } = await h.open();
    assert.ok(line.id.length > 0);
    assert.equal(line.connect.kind, h.media === "webrtc" ? "webrtc" : h.media === "relay" ? "relay" : "none");
    if (line.connect.kind === "webrtc") assert.ok(line.connect.answer.length > 0);
    assert.equal(line.media !== undefined, h.media === "relay");
    await tick();
    assert.ok(events.some((e) => e.type === "started"), "started event");
  });

  test(`${name}: maps transcripts, hand-offs, usage and standby`, async () => {
    const h = await makeHarness();
    const { line, events } = await h.open();
    h.drive.heard("book a flight");
    h.drive.said("Let me check.");
    await h.drive.task("book a flight", "prov-1");
    if (h.drive.interrupt) h.drive.interrupt();
    h.drive.standby?.();
    h.drive.awake?.();
    const types = events.map((e) => e.type);
    assert.ok(types.includes("heard"), "heard");
    assert.ok(types.includes("said"), "said");
    const task = events.find((e) => e.type === "task");
    assert.ok(task && task.type === "task", "task");
    if (task && task.type === "task") {
      assert.equal(task.taskId, "prov-1");
      if (h.capabilities.taskRequest) assert.equal(task.request, "book a flight");
    }
    if (h.drive.interrupt) assert.ok(types.includes("interrupted"), "interrupted");
    if (h.drive.standby) assert.ok(types.includes("standby") && types.indexOf("standby") < types.indexOf("awake"), "standby then awake");
    const heard = events.find((e) => e.type === "heard");
    assert.ok(heard && heard.type === "heard" && heard.delta === "book a flight");
  });

  test(`${name}: say() resolves accepted once the provider takes it`, async () => {
    const h = await makeHarness();
    const { line } = await h.open();
    const promise = line.say("Your deploy finished.", "task-1");
    h.drive.acknowledge?.();
    assert.equal(await promise, "accepted");
  });

  test(`${name}: say() resolves refused when the provider refuses`, async () => {
    const h = await makeHarness();
    if (!h.drive.refuseNext) return;
    const { line } = await h.open();
    h.drive.refuseNext!();
    const promise = line.say("Nope.");
    h.drive.refuseNext!();
    assert.equal(await promise, "refused");
    assert.ok(line.undelivered().some((p) => p.text === "Nope."), "refused reply is undelivered");
  });

  test(`${name}: a provider close is a closed event; a server close is silent`, async () => {
    const h = await makeHarness();
    const a = await h.open();
    await a.line.close();
    await tick();
    assert.equal(a.events.filter((e) => e.type === "closed").length, 0, "server close is silent");
    const b = await h.open();
    h.drive.close("MAXIMUM_SESSION_LENGTH_REACHED", 7200);
    const closed = b.events.find((e) => e.type === "closed");
    assert.ok(closed && closed.type === "closed", "closed event");
    if (closed && closed.type === "closed") {
      assert.match(closed.reason ?? "", /MAXIMUM/);
      if (closed.seconds !== undefined) assert.equal(closed.seconds, 7200);
    }
    await b.line.close();
  });

  test(`${name}: never lets the key out in an error`, async () => {
    const h = await makeHarness();
    const { line, events } = await h.open();
    h.drive.leakKey?.();
    const errors = events.filter((e) => e.type === "error");
    if (errors.length > 0) {
      for (const error of errors) assert.ok(!JSON.stringify(error).includes(h.apiKey), "key leaked");
    }
    await line.close();
  });

  test(`${name}: a rejected key is a bad_key VoiceAdapterError that started nothing`, async () => {
    const h = await makeHarness();
    const { error } = await h.openWithRejectedKey();
    assert.ok(error instanceof VoiceAdapterError, "VoiceAdapterError");
    if (error instanceof VoiceAdapterError) {
      assert.equal(error.code, "bad_key");
      assert.equal(error.started, false);
      assert.equal(error.adapter, name);
      assert.ok(!error.message.includes("wrong-key"), "key in message");
    }
  });

  test(`${name}: relay adapters carry audio both ways when present`, async () => {
    const h = await makeHarness();
    const { line } = await h.open();
    if (h.media !== "relay") return;
    const media = line.media!;
    let received = 0;
    media.onAudio((chunk) => {
      received += chunk.byteLength;
    });
    const signals: string[] = [];
    media.onSignal((s) => signals.push(s));
    media.sendAudio(pcm(0.02));
    if (h.drive.pushAudio) h.drive.pushAudio(pcm(0.02));
    if (h.drive.interrupt) h.drive.interrupt();
    assert.ok(received > 0, "provider audio reached the relay");
    assert.deepEqual(signals, ["interrupted"]);
  });
}
