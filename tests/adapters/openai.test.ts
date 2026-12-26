import { test } from "node:test";
import assert from "node:assert/strict";
import { GPT_LIVE_MODEL, openaiLive } from "../../src/adapters/openai.ts";
import { OPENAI_CAPABILITIES } from "../../src/adapters/openai.ts";
import { VoiceAdapterError } from "../../src/errors.ts";
import { KEY, FakeSocket, type Harness, baseInput } from "./harness.ts";
import { adapterSuite, collect, tick } from "./suite.ts";

function fakeResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A sideband that can be armed to refuse the next commentary append, in either order. */
class RefusingSocket extends FakeSocket {
  armed = false;
  override send(data: string | Buffer, options?: { binary?: boolean }): void {
    super.send(data, options);
    if (this.armed && typeof data === "string" && data.includes('"session.commentary.append"')) {
      this.armed = false;
      const id = (JSON.parse(data) as { event_id: string }).event_id;
      queueMicrotask(() => this.receiveText({ type: "error", error: { code: "context_injection_incomplete", client_event_id: id, message: "Not delivered" } }));
    }
  }
}

interface Built extends Harness {
  requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }>;
  sockets: FakeSocket[];
}

function build(options: { apiKey?: string; status?: number; errorBody?: unknown; attachFails?: boolean } = {}): Built {
  const apiKey = options.apiKey ?? KEY;
  const requests: Built["requests"] = [];
  const sockets: RefusingSocket[] = [];
  const adapter = openaiLive({
    apiKey,
    fetch: async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      if (options.status) return fakeResponse(options.status, options.errorBody);
      return fakeResponse(201, { session: { id: "sess_live_123" }, transport: { type: "webrtc", sdp: "v=0\r\nanswer-sdp" } });
    },
    createSocket: (url, headers) => {
      const socket = new RefusingSocket(url, headers);
      sockets.push(socket);
      queueMicrotask(() => {
        if (options.attachFails && sockets.length === 1) return socket.drop();
        socket.open();
        socket.receiveText({ type: "session.started", event_id: "ev_started" });
      });
      return socket as unknown as ReturnType<NonNullable<Parameters<typeof openaiLive>[0]["createSocket"]>>;
    },
  });
  const live = () => sockets.find((s) => !s.closed) ?? sockets.at(-1)!;
  const lastCommentaryId = () => {
    const ids = live()
      .sentJson()
      .filter((m) => m.type === "session.commentary.append")
      .map((m) => m.event_id as string);
    return ids.at(-1);
  };
  return {
    adapter,
    capabilities: OPENAI_CAPABILITIES,
    media: "webrtc",
    apiKey,
    requests,
    sockets,
    badNative: { speechEagerness: "extreme" },
    open: async (input) => {
      const line = await adapter.open(baseInput(input));
      return { line, events: collect(line) };
    },
    drive: {
      heard: (text) => live().receiveText({ type: "session.input_transcript.delta", delta: text, start_ms: 10 }),
      said: (text) => live().receiveText({ type: "session.output_transcript.delta", delta: text }),
      task: (_request, id) => live().receiveText({ type: "session.delegation.created", delegation: { id }, offset_ms: 5 }),
      close: (reason, seconds) => live().receiveText({ type: "session.closed", event_id: "ev_end", reason, usage: { seconds } }),
      standby: () => live().receiveText({ type: "session.paused", event_id: "ev_p" }),
      awake: () => live().receiveText({ type: "session.resumed", event_id: "ev_r" }),
      refuseNext: () => {
        live().armed = true;
      },
      acknowledge: () => live().receiveText({ type: "session.commentary.appended", event_id: "ev_ack", client_event_id: lastCommentaryId() }),
      leakKey: () => live().receiveText({ type: "error", event_id: "ev_err", error: { message: `bad key ${apiKey}` } }),
    },
    openWithRejectedKey: async () => {
      const h = build({ apiKey: "wrong-key", status: 401, errorBody: { error: { message: "Incorrect API key provided: wrong-key", code: "invalid_api_key" } } });
      try {
        await h.adapter.open(baseInput());
        return { error: null };
      } catch (error) {
        return { error };
      }
    },
  };
}

adapterSuite("openai", () => build());

test("openai: creates a WebRTC session with the documented shape and attaches with the key", async () => {
  const h = build();
  const line = await h.adapter.open(
    baseInput({
      session: { instructions: "You are Atlas.", history: [{ role: "user", text: "Hi" }], native: { voice: "cinder", speechEagerness: "low" } },
    }),
  );
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0]!.url, "https://api.openai.com/v1/live/sessions");
  assert.equal(h.requests[0]!.headers.get("authorization"), `Bearer ${KEY}`);
  const body = h.requests[0]!.body as { session: Record<string, unknown>; transport: unknown };
  assert.deepEqual(body.transport, { type: "webrtc", sdp: "v=0\r\noffer-sdp" });
  assert.equal(body.session.model, GPT_LIVE_MODEL);
  assert.equal(body.session.instructions, "You are Atlas.");
  assert.deepEqual(body.session.delegation, { type: "client" });
  assert.deepEqual(body.session.audio, { output: { voice: "cinder" } });
  assert.equal(body.session.speech_eagerness, "low");
  assert.deepEqual(body.session.wake_policy, { type: "speech" });
  assert.equal(body.session.idle_timeout_s, 20);
  assert.deepEqual(h.sockets[0]!.url, "wss://api.openai.com/v1/live/sessions/sess_live_123/attach");
  assert.equal(h.sockets[0]!.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(line.id, "sess_live_123");
  assert.deepEqual(line.connect, { kind: "webrtc", answer: "v=0\r\nanswer-sdp" });
  await line.close();
});

test("openai: standby off removes the pause policy; a reconnect adds a developer directive and speaks pending replies", async () => {
  const h = build();
  await h.adapter.open(baseInput({ standby: false }));
  const session = (h.requests[0]!.body as { session: Record<string, unknown> }).session;
  assert.equal("wake_policy" in session, false);
  assert.equal("idle_timeout_s" in session, false);
  await h.sockets[0]!.close();

  const h2 = build();
  const line = await h2.adapter.open(
    baseInput({
      reconnecting: true,
      history: [{ role: "user", text: "Hi" }, { role: "assistant", text: "Hello" }, { role: "user", text: "Status?" }],
      openingSpeech: [{ text: "Your deploy finished.", taskId: "t1" }],
    }),
  );
  const input = (h2.requests[0]!.body as { session: { input: Array<{ role: string; content: Array<{ text: string }> }> } }).session.input;
  assert.equal(input.length, 4);
  assert.equal(input[3]!.role, "developer");
  assert.match(input[3]!.content[0]!.text, /reconnected/);
  assert.match(input[3]!.content[0]!.text, /Your deploy finished\./);
  await tick();
  const sent = h2.sockets[0]!.sentJson();
  assert.equal(sent[0]!.type, "session.commentary.append");
  assert.equal(sent[0]!.delegation_id, "t1");
  await line.close();
});

test("openai: say tracks delivery by acknowledgement, refusal and close", async () => {
  const h = build();
  const { line, events } = await h.open();
  const accepted = line.say("One", "a");
  h.drive.acknowledge!();
  assert.equal(await accepted, "accepted");
  h.drive.refuseNext!();
  const refused = line.say("Two", "b");
  assert.equal(await refused, "refused");
  assert.deepEqual(line.undelivered(), [{ text: "Two", taskId: "b" }]);
  const unknown = line.say("Three", "c");
  h.drive.close("network");
  assert.equal(await unknown, "unknown");
  assert.ok(events.some((e) => e.type === "closed" && e.reason === "network"));
  assert.deepEqual(line.undelivered(), [{ text: "Two", taskId: "b" }, { text: "Three", taskId: "c" }]);
});

test("openai: ignores audio mirror frames and events it does not know", async () => {
  const h = build();
  const { line, events } = await h.open();
  h.sockets[0]!.receiveText({ type: "session.input_audio.append", audio: "AAAA" });
  h.sockets[0]!.receiveText({ type: "session.output_audio.delta", delta: "BBBB" });
  h.sockets[0]!.receiveText({ type: "rate_limits.updated" });
  h.sockets[0]!.receiveText("not json");
  await tick();
  assert.deepEqual(events.filter((e) => e.type !== "started"), []);
  await line.close();
});

test("openai: context and instruct use the thinking and instructions channels", async () => {
  const h = build();
  const { line } = await h.open();
  line.context!("Working on it", "t1");
  line.instruct!("Keep it short.");
  const sent = h.sockets[0]!.sentJson();
  assert.equal(sent[0]!.type, "session.thinking.append");
  assert.equal(sent[0]!.delegation_id, "t1");
  assert.equal(sent[1]!.type, "session.instructions.append");
  await line.close();
});

test("openai: maps provider failures to shared codes without leaking the key", async () => {
  const cases: Array<{ status: number; body: unknown; code: string }> = [
    { status: 401, body: { error: { code: "invalid_api_key" } }, code: "bad_key" },
    { status: 402, body: { error: { code: "insufficient_quota", message: "quota" } }, code: "no_credit" },
    { status: 429, body: { error: { code: "rate_limit_exceeded" } }, code: "rate_limited" },
    { status: 500, body: { error: { message: `boom ${KEY}` } }, code: "provider_error" },
  ];
  for (const c of cases) {
    const h = build({ status: c.status, errorBody: c.body });
    await assert.rejects(h.adapter.open(baseInput()), (error: unknown) => {
      assert.ok(error instanceof VoiceAdapterError);
      assert.equal(error.code, c.code);
      assert.equal(error.started, false);
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  }
  const unreachable = openaiLive({ apiKey: KEY, fetch: async () => { throw new Error("ECONNREFUSED"); }, createSocket: () => { throw new Error("unused"); } });
  await assert.rejects(unreachable.open(baseInput()), (e: unknown) => e instanceof VoiceAdapterError && e.code === "connection_failed");
});

test("openai: a sideband that drops before attaching started a session, so no fallback", async () => {
  const h = build({ attachFails: true });
  await assert.rejects(h.adapter.open(baseInput()), (error: unknown) => {
    assert.ok(error instanceof VoiceAdapterError);
    assert.equal(error.code, "connection_failed");
    assert.equal(error.started, true);
    return true;
  });
  // The orphan session is closed over a fresh socket.
  await tick(10);
  const cleanup = h.sockets.at(-1)!;
  assert.ok(cleanup.sentJson().some((m) => m.type === "session.close"));
});
