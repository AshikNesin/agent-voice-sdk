import { test } from "node:test";
import assert from "node:assert/strict";
import { DEEPGRAM_CONVERSE_URL, DEEPGRAM_DELEGATE_FUNCTION, DEFAULT_DEEPGRAM_THINK, deepgram } from "../../src/adapters/deepgram.ts";
import { DEEPGRAM_CAPABILITIES } from "../../src/adapters/deepgram.ts";
import { VoiceAdapterError } from "../../src/errors.ts";
import { KEY, FakeSocket, asMediaSocket, baseInput, pcm, type Harness } from "./harness.ts";
import { adapterSuite, collect, tick } from "./suite.ts";

/** Speaks Deepgram's handshake: sends Welcome on open and applies the first Settings it receives. */
class DeepgramSocket extends FakeSocket {
  private applied = false;
  override open(): void {
    super.open();
    this.receiveText({ type: "Welcome", request_id: "req-welcome" });
  }
  override send(data: string | Buffer, options?: { binary?: boolean }): void {
    super.send(data, options);
    if (typeof data === "string" && data.includes('"type":"Settings"') && !this.applied) {
      this.applied = true;
      queueMicrotask(() => this.receiveText({ type: "SettingsApplied", request_id: "req-1" }));
    }
  }
}

interface Built extends Harness {
  sockets: FakeSocket[];
}

function build(options: { apiKey?: string; sleepAfterMs?: number } = {}): Built {
  const apiKey = options.apiKey ?? KEY;
  const sockets: FakeSocket[] = [];
  const adapter = deepgram({
    apiKey,
    ...(options.sleepAfterMs !== undefined ? { sleepAfterMs: options.sleepAfterMs } : {}),
    keepAliveMs: 60,
    connectTimeoutMs: 500,
    createSocket: (url, headers) => {
      const socket = new DeepgramSocket(url, headers);
      sockets.push(socket);
      queueMicrotask(() => {
        if (apiKey === "wrong-key") {
          socket.emit("unexpected-response", 401);
          socket.drop();
          return;
        }
        socket.open();
      });
      return asMediaSocket(socket);
    },
  });
  const live = () => sockets.find((s) => !s.closed) ?? sockets.at(-1)!;
  return {
    adapter,
    capabilities: DEEPGRAM_CAPABILITIES,
    media: "relay",
    apiKey,
    sockets,
    badNative: { think: { provider: { type: "nope", model: "x" } } },
    open: async (input) => {
      const line = await adapter.open(baseInput(input));
      return { line, events: collect(line) };
    },
    drive: {
      heard: (text) => live().receiveText({ type: "ConversationText", role: "user", content: text }),
      said: (text) => live().receiveText({ type: "ConversationText", role: "assistant", content: text }),
      task: (request, id) =>
        live().receiveText({ type: "FunctionCallRequest", functions: [{ id, name: DEEPGRAM_DELEGATE_FUNCTION, arguments: { request } }] }),
      close: (reason) => live().drop(1006, reason ?? ""),
      refuseNext: undefined,
      acknowledge: undefined,
      interrupt: () => live().receiveText({ type: "UserStartedSpeaking" }),
      pushAudio: (chunk) => live().receiveBinary(chunk),
      leakKey: () => live().receiveText({ type: "Error", code: "BAD", description: `key ${apiKey}` }),
    },
    openWithRejectedKey: async () => {
      const h = build({ apiKey: "wrong-key" });
      try {
        await h.adapter.open(baseInput());
        return { error: null };
      } catch (error) {
        return { error };
      }
    },
  };
}

adapterSuite("deepgram", () => build());

test("deepgram: sends Settings with history, the delegate function and the voice, and relays audio", async () => {
  const h = build();
  const line = await h.adapter.open(
    baseInput({
      session: { instructions: "You are Atlas.", history: [{ role: "user", text: "Hi" }], native: { voice: "aura-2-luna-en", greeting: "Hi, it's Atlas." } },
    }),
  );
  const settings = h.sockets[0]!.sentJson()[0]!;
  assert.equal(settings.type, "Settings");
  assert.equal(h.sockets[0]!.headers.Authorization, `Token ${KEY}`);
  assert.deepEqual(settings.agent.context.messages, [{ type: "History", role: "user", content: "Hi" }]);
  assert.equal(settings.agent.greeting, "Hi, it's Atlas.");
  assert.equal(settings.agent.think.prompt, "You are Atlas.");
  assert.equal(settings.agent.think.functions[0].name, DEEPGRAM_DELEGATE_FUNCTION);
  assert.equal(settings.agent.think.functions[0].defer_until_eot, true);
  assert.deepEqual(settings.agent.think.provider, DEFAULT_DEEPGRAM_THINK.provider);
  assert.deepEqual(settings.agent.speak, { provider: { type: "deepgram", version: "v1", model: "aura-2-luna-en" } });
  assert.deepEqual(settings.audio.output, { encoding: "linear16", sample_rate: 24_000, container: "none" });

  let received = 0;
  line.media!.onAudio((chunk) => {
    received += chunk.byteLength;
  });
  line.media!.sendAudio(pcm(0.02));
  h.drive.pushAudio!(pcm(0.02));
  assert.equal(h.sockets[0]!.sentBinaryBytes(), pcm(0.02).byteLength);
  assert.equal(received, pcm(0.02).byteLength);
  await line.close();
  assert.equal(h.sockets[0]!.closeReason, "hangup");
});

test("deepgram: a task carries the user's words and is answered at once", async () => {
  const h = build();
  const { line, events } = await h.open();
  h.drive.task("Book a flight", "fc-1");
  const task = events.find((e) => e.type === "task");
  assert.ok(task && task.type === "task" && task.taskId === "fc-1" && task.request === "Book a flight");
  const response = h.sockets[0]!.sentJson().find((m) => m.type === "FunctionCallResponse")!;
  assert.equal(response.id, "fc-1");
  assert.equal(response.name, DEEPGRAM_DELEGATE_FUNCTION);
  await line.close();
});

test("deepgram: say injects a message; a refusal or a spoken reply leaves undelivered()", async () => {
  const h = build();
  const { line } = await h.open();
  assert.equal(await line.say("One", "a"), "accepted");
  assert.equal(await line.say("Two", "b"), "accepted");
  assert.equal(line.undelivered().length, 2);
  h.sockets[0]!.receiveText({ type: "InjectionRefused" });
  assert.deepEqual(line.undelivered().map((p) => p.text), ["One", "Two"], "refused One, pending Two");
  h.sockets[0]!.receiveText({ type: "AgentAudioDone" });
  assert.deepEqual(line.undelivered().map((p) => p.text), ["One"], "spoken Two leaves, refused One stays");
  await line.close();
});

test("deepgram: context becomes a replacing prompt line and instruct a plain one", async () => {
  const h = build();
  const { line } = await h.open();
  line.context!("Still working", "t1");
  line.instruct!("Keep replies short.");
  const updates = h.sockets[0]!.sentJson().filter((m) => m.type === "UpdatePrompt");
  assert.match(updates[0]!.prompt, /Background update/);
  assert.equal(updates[1]!.prompt, "Keep replies short.");
  await line.close();
});

test("deepgram: standby closes the billed socket silently and speech wakes it with the held audio", async () => {
  const h = build({ sleepAfterMs: 40 });
  const { line, events } = await h.open();
  await tick(70);
  assert.ok(events.some((e) => e.type === "standby"), "standby");
  assert.equal(events.some((e) => e.type === "closed"), false, "no closed");
  assert.equal(h.sockets[0]!.closeReason, "standby");

  // Loud microphone audio, three frames, wakes the line and flushes what was held.
  line.media!.sendAudio(pcm(0.02, 24_000, 0.5));
  line.media!.sendAudio(pcm(0.02, 24_000, 0.5));
  line.media!.sendAudio(pcm(0.02, 24_000, 0.5));
  line.media!.sendAudio(pcm(0.02, 24_000, 0.5));
  await tick(20);
  assert.equal(h.sockets.length, 2);
  assert.ok(events.some((e) => e.type === "awake"), "awake");
  assert.ok(h.sockets[1]!.sentBinaryBytes() > 0, "held audio flushed");
  const settings = h.sockets[1]!.sentJson()[0]!;
  assert.equal(settings.type, "Settings");

  // Going quiet sleeps again; a server reply wakes it and is injected.
  await tick(80);
  assert.equal(events.filter((e) => e.type === "standby").length, 2);
  assert.equal(await line.say("Done!", "t"), "accepted");
  await tick(20);
  assert.equal(h.sockets.length, 3);
  assert.ok(h.sockets[2]!.sentJson().some((m) => m.type === "InjectAgentMessage" && m.message === "Done!"));
  await line.close();
});

test("deepgram: keepAwake holds the line while work runs", async () => {
  const h = build({ sleepAfterMs: 30 });
  const { line, events } = await h.open();
  line.keepAwake!(true);
  await tick(60);
  assert.equal(events.some((e) => e.type === "standby"), false);
  line.keepAwake!(false);
  await tick(60);
  assert.equal(events.some((e) => e.type === "standby"), true);
  await line.close();
});

test("deepgram: uses the agent endpoint, waits for Welcome before Settings, and omits an empty context", async () => {
  const h = build();
  await h.adapter.open(baseInput({ history: [], session: { instructions: "x", history: [] } }));
  assert.equal(h.sockets[0]!.url, DEEPGRAM_CONVERSE_URL);
  assert.equal(DEEPGRAM_CONVERSE_URL, "wss://agent.deepgram.com/v1/agent/converse");
  const settings = h.sockets[0]!.sentJson()[0]!;
  assert.equal(settings.type, "Settings");
  assert.equal("context" in settings.agent, false);
  await h.adapter.open(baseInput());
  assert.ok(h.sockets[1]!.sentJson()[0]!.agent.context);
});

test("deepgram: an Error before Settings is applied fails the open with the provider's reason", async () => {
  const h = build();
  const sockets: FakeSocket[] = h.sockets;
  const adapter = deepgram({
    apiKey: KEY,
    connectTimeoutMs: 500,
    createSocket: (url, headers) => {
      const socket = new FakeSocket(url, headers);
      sockets.push(socket);
      queueMicrotask(() => {
        socket.open();
        socket.receiveText({ type: "Welcome" });
        socket.receiveText({ type: "Error", code: "BAD_REQUEST", description: `model not available for ${KEY}` });
      });
      return asMediaSocket(socket);
    },
  });
  await assert.rejects(adapter.open(baseInput()), (error: unknown) => {
    assert.ok(error instanceof VoiceAdapterError);
    assert.equal(error.code, "provider_error");
    assert.equal(error.started, false);
    assert.match(error.message, /model not available/);
    assert.ok(!error.message.includes(KEY));
    return true;
  });
});

test("deepgram: retired think models are swapped for current ones and transcript segments are marked complete", async () => {
  const h = build();
  const { line, events } = await h.open({
    session: { instructions: "x", history: [], native: { think: { provider: { type: "open_ai", model: "gpt-5-mini" } } } },
  });
  assert.deepEqual(h.sockets[0]!.sentJson()[0]!.agent.think.provider, { type: "open_ai", model: "gpt-6-luna" });
  h.drive.heard("Hello");
  const heard = events.find((e) => e.type === "heard");
  assert.ok(heard && heard.type === "heard" && heard.complete === true);
  await line.close();
  assert.deepEqual(DEFAULT_DEEPGRAM_THINK.provider, { type: "open_ai", model: "gpt-6-luna", reasoning_mode: "low" });
});

test("deepgram: a rejected key maps to bad_key and started nothing", async () => {
  const h = build({ apiKey: "wrong-key" });
  await assert.rejects(h.adapter.open(baseInput()), (error: unknown) => {
    assert.ok(error instanceof VoiceAdapterError);
    assert.equal(error.code, "bad_key");
    assert.equal(error.started, false);
    return true;
  });
});
