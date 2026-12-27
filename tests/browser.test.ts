import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeAdapter } from "../src/adapters/fake.ts";
import { fakeClient } from "../src/adapters/fake-client.ts";
import { createVoiceClient } from "../src/client.ts";
import { createVoiceHandler } from "../src/handler.ts";
import { createVoiceCall } from "../src/browser/client.ts";
import { deepgramClient } from "../src/adapters/deepgram-client.ts";
import { createDuckingState, stepDucking } from "../src/browser/ducking.ts";
import { floatToInt16, int16ToFloat } from "../src/browser/relay-media.ts";
import { micError } from "../src/browser/media.ts";
import type { VoiceCall, VoiceCallState } from "../src/browser/types.ts";

interface Rig {
  readonly call: VoiceCall;
  readonly server: ReturnType<typeof fakeAdapter>;
  readonly states: VoiceCallState["status"][];
  readonly posts: string[];
  readonly handler: ReturnType<typeof createVoiceHandler>;
}

function rig(options: { clientAdapters?: ReturnType<typeof fakeClient>[] } = {}): Rig {
  const server = fakeAdapter({ media: "none" });
  const handler = createVoiceHandler(createVoiceClient({ adapters: [server] }), {
    authorize: () => ({ id: "u1" }),
    session: () => ({ instructions: "You are a test.", history: [] }),
    onTask: (input) => `Done: ${input.request}`,
    timings: { handoffWaitMs: 5, pageGoneMs: 0, reconnectWindowMs: 2_000 },
  });
  const posts: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST") posts.push(url);
    return handler.fetch(new Request(input, init));
  };
  const call = createVoiceCall({ endpoint: "http://app.test/api/voice", adapters: options.clientAdapters ?? [fakeClient()], fetch });
  const states: VoiceCallState["status"][] = [];
  call.subscribe(() => {
    const status = call.getState().status;
    if (states.at(-1) !== status) states.push(status);
  });
  return { call, server, states, posts, handler };
}

const tick = (ms = 15) => new Promise<void>((r) => setTimeout(r, ms));

test("browser: start, captions, working, hang-up against the real handler", async () => {
  const r = rig();
  await r.call.start();
  assert.equal(r.call.getState().status, "listening");
  assert.equal(r.call.getState().adapter, "fake");
  assert.deepEqual(r.posts, ["http://app.test/api/voice"]);
  r.server.controller.hear("Hello");
  r.server.controller.task("Do the thing");
  await tick();
  await tick();
  let state = r.call.getState();
  assert.deepEqual(state.transcript.map((t) => t.text), ["Hello", "Done: Do the thing"]);
  assert.ok(r.states.includes("working"), `working seen in ${r.states.join(",")}`);
  assert.equal(state.status, "listening");
  assert.equal(r.server.controller.lines[0]!.said[0]!.text, "Done: Do the thing");
  await r.call.end();
  await tick();
  state = r.call.getState();
  assert.equal(state.status, "idle");
  assert.equal(state.callId, null);
  assert.equal(r.server.controller.lines[0]!.closed, true);
  assert.equal(r.handler.calls.active().length, 0);
});

test("browser: a drop reconnects through the server and comes back listening", async () => {
  const r = rig();
  await r.call.start();
  r.server.controller.drop("network");
  await tick(40);
  assert.equal(r.call.getState().status, "listening");
  assert.ok(r.states.includes("reconnecting"), `reconnecting seen in ${r.states.join(",")}`);
  assert.equal(r.server.controller.lines.length, 2);
  assert.ok(r.posts.some((p) => p.endsWith("/redial")));
  await r.call.end();
});

test("browser: standby from the server shows as standby, and wake shows as standby until live", async () => {
  const r = rig();
  await r.call.start();
  r.server.controller.standby();
  await tick();
  assert.equal(r.call.getState().status, "standby");
  r.server.controller.awake();
  await tick();
  assert.equal(r.call.getState().status, "listening");
  await r.call.end();
});

test("browser: server hang-up and other-user refusals end the call", async () => {
  const r = rig();
  await r.call.start();
  const id = r.call.getState().callId!;
  await r.handler.calls.end(id, "idle");
  await tick();
  assert.equal(r.call.getState().status, "idle");
  assert.equal(r.call.getState().warning, "Ended after 0 seconds of quiet.");

  const s = rig();
  // Authorize changes its mind: the event stream is refused, so the call is over.
  await s.call.start();
  await s.handler.calls.stop("server_stop");
  await tick();
  assert.equal(s.call.getState().status, "idle");
});

test("browser: mute is local and toggles; starting twice is refused; unknown adapter is a validation error", async () => {
  const r = rig();
  await r.call.start();
  assert.equal(r.call.getState().muted, false);
  r.call.toggleMute();
  assert.equal(r.call.getState().muted, true);
  r.call.setMute(false);
  assert.equal(r.call.getState().muted, false);
  await r.call.start();
  assert.equal(r.call.getState().error?.code, "already_on_call");
  await r.call.end();
  await r.call.start({ adapter: "nope" });
  assert.equal(r.call.getState().error?.code, "validation");
  assert.equal(r.call.getState().status, "idle");
});

test("browser: a server adapter with no browser counterpart ends the call with a clear error", async () => {
  const r = rig({ clientAdapters: [fakeClient("someone-else")] });
  await r.call.start();
  await tick();
  const state = r.call.getState();
  assert.equal(state.status, "idle");
  assert.match(state.error?.message ?? "", /no browser adapter/);
  assert.equal(r.handler.calls.active().length, 0, "the server call was hung up");
});

test("browser: microphone failures distinguish permission, device and busy", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const fail = (error: DOMException) => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { mediaDevices: { getUserMedia: async () => Promise.reject(error) } },
    });
  };
  const make = () => {
    const server = fakeAdapter({ media: "relay" });
    const handler = createVoiceHandler(createVoiceClient({ adapters: [server] }), {
      authorize: () => ({ id: "u1" }),
      session: () => ({ instructions: "", history: [] }),
      onTask: () => {},
      timings: { pageGoneMs: 0 },
    });
    return createVoiceCall({
      endpoint: "http://app.test/api/voice",
      adapters: [deepgramClient()],
      fetch: async (input, init) => handler.fetch(new Request(input, init)),
    });
  };
  try {
    fail(new DOMException("denied", "NotAllowedError"));
    const a = make();
    await a.start();
    assert.deepEqual(a.getState().error?.code, "permission_denied");
    fail(new DOMException("none", "NotFoundError"));
    const b = make();
    await b.start();
    assert.equal(b.getState().error?.code, "no_device");
    fail(new DOMException("busy", "NotReadableError"));
    const c = make();
    await c.start();
    assert.equal(c.getState().error?.code, "busy");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    const d = make();
    await d.start();
    assert.equal(d.getState().error?.code, "unsupported");
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
  assert.equal(micError(new Error("x")).micCode, "unsupported");
});

test("browser: a relay adapter refuses the wrong connect kind", async () => {
  const relay = deepgramClient();
  await assert.rejects(relay.connect({ kind: "webrtc", answer: "" }, {} as never, undefined), /relay ticket/);
});

test("browser: PCM conversion round-trips and clips", () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1.5, -1.5]);
  const bytes = new Uint8Array(floatToInt16(samples).buffer);
  const back = int16ToFloat(bytes);
  assert.equal(back.length, 5);
  assert.equal(back[0], 0);
  assert.ok(Math.abs(back[1]! - 0.5) < 0.001);
  assert.ok(Math.abs(back[3]! - 1) < 0.001);
  assert.ok(Math.abs(back[4]! + 1) < 0.001);
});

test("browser: ducking lowers playback only for speech above the echo baseline and restores after quiet", () => {
  let s = createDuckingState();
  const step = (mic: number, remote: number, dt = 30, muted = false) => (s = stepDucking(s, { micLevel: mic, remoteLevel: remote, muted, dtMs: dt }));
  // Remote playing, mic quiet: learn the baseline.
  step(0.01, 0.1);
  step(0.01, 0.1);
  // Echo at the baseline does not duck.
  for (let i = 0; i < 10; i++) step(0.012, 0.1);
  assert.equal(s.ducked, false);
  // Loud speech ducks after 120 ms.
  step(0.2, 0.1);
  step(0.2, 0.1);
  step(0.2, 0.1);
  step(0.2, 0.1);
  assert.equal(s.ducked, true);
  assert.equal(s.volume, 0.15);
  // Quiet for 600 ms restores.
  for (let i = 0; i < 21; i++) step(0.01, 0.1);
  assert.equal(s.ducked, false);
  assert.equal(s.volume, 1);
  // A muted mic never ducks.
  for (let i = 0; i < 10; i++) step(0.5, 0.1, 30, true);
  assert.equal(s.ducked, false);
});
