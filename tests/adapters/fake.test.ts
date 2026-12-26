import { test } from "node:test";
import assert from "node:assert/strict";
import { FAKE_CAPABILITIES, fakeAdapter } from "../../src/adapters/fake.ts";
import { KEY, baseInput, pcm, type Harness } from "./harness.ts";
import { adapterSuite, collect, tick } from "./suite.ts";

function build(options: { media?: "relay" | "none"; holdAcks?: boolean } = {}): Harness {
  const adapter = fakeAdapter({ media: options.media ?? "none", holdAcks: options.holdAcks });
  const c = adapter.controller;
  return {
    adapter,
    capabilities: FAKE_CAPABILITIES,
    media: options.media ?? "none",
    apiKey: KEY,
    badNative: { voice: "x" },
    open: async (input) => {
      const line = await adapter.open(baseInput(input));
      return { line, events: collect(line) };
    },
    drive: {
      heard: c.hear,
      said: c.say,
      task: (request, taskId) => c.task(request, taskId),
      close: c.close,
      standby: c.standby,
      awake: c.awake,
      refuseNext: c.refuseNextSay,
      acknowledge: () => {
        c.holdAcks();
        c.releaseAcks();
      },
      interrupt: c.interrupt,
      leakKey: () => c.emit({ type: "error", message: `bad key ${KEY}` }),
    },
    openWithRejectedKey: async () => {
      try {
        await fakeAdapter({ rejectKey: true }).open(baseInput());
        return { error: null };
      } catch (error) {
        return { error };
      }
    },
  };
}

adapterSuite("fake", () => build());

test("fake: plays a script in order and a drop closes the line", async () => {
  const adapter = fakeAdapter({
    script: [
      { say: "Hello!" },
      { hear: "Check my email" },
      { task: true, request: "Check my email" },
      { wait: 5 },
      { drop: true, reason: "network" },
    ],
  });
  const events: unknown[] = [];
  const line = await adapter.open(baseInput());
  line.onEvent((e) => events.push(e.type === "closed" ? `closed:${e.reason}` : e.type));
  await tick(40);
  assert.deepEqual(events, ["started", "said", "heard", "task", "closed:network"]);
});

test("fake: held acknowledgements resolve unknown on a drop and surface in undelivered()", async () => {
  const adapter = fakeAdapter({ holdAcks: true });
  const line = await adapter.open(baseInput());
  const delivery = line.say("Held reply", "task-9");
  adapter.controller.drop();
  assert.equal(await delivery, "unknown");
  assert.deepEqual(line.undelivered(), [{ text: "Held reply", taskId: "task-9" }]);
});

test("fake: relay media counts audio and can be pushed from the provider", async () => {
  const adapter = fakeAdapter({ media: "relay" });
  const { line } = await (async () => {
    const opened = await adapter.open(baseInput());
    return { line: opened };
  })();
  assert.equal(line.connect.kind, "relay");
  let got = 0;
  line.media!.onAudio((chunk) => {
    got += chunk.byteLength;
  });
  line.media!.sendAudio(pcm(0.01));
  adapter.controller.current()!.events; // state is readable
  const state = adapter.controller.lines[0]!;
  assert.equal(state.audioIn, pcm(0.01).byteLength);
  await line.close();
});
