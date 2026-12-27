import { test } from "node:test";
import assert from "node:assert/strict";
import { openRelayMedia, floatToInt16 } from "../src/browser/relay-media.ts";
import { openaiLiveClient } from "../src/adapters/openai-client.ts";
import { deepgramClient } from "../src/adapters/deepgram-client.ts";
import { preparePeer, applyMute } from "../src/browser/media.ts";
import { RELAY_SAMPLE_RATE } from "../src/relay.ts";
import {
  FakeAudioContext,
  FakeAudioElement,
  FakeBrowserSocket,
  FakeTrack,
  FakePeerConnection,
  FakeStream,
  installBrowserGlobals,
} from "./browser-fakes.ts";
import type { BrowserMediaContext } from "../src/browser/types.ts";

const tick = (ms = 70) => new Promise<void>((r) => setTimeout(r, ms));

interface TestContext {
  readonly levels: Array<{ mic: number; bot: number }>;
  interrupted: number;
  closed: number;
  muted: boolean;
}

function context(): BrowserMediaContext & TestContext {
  const state: TestContext = { levels: [], interrupted: 0, closed: 0, muted: false };
  const stream = new FakeStream() as unknown as MediaStream;
  const createContext = () => new FakeAudioContext() as unknown as AudioContext;
  return {
    ...state,
    get levels() {
      return state.levels;
    },
    get interrupted() {
      return state.interrupted;
    },
    get closed() {
      return state.closed;
    },
    get muted() {
      return state.muted;
    },
    set muted(v) {
      state.muted = v;
    },
    stream,
    isMuted: () => state.muted,
    onLevels: (l) => state.levels.push(l),
    onInterrupted: () => {
      state.interrupted += 1;
    },
    onClosed: () => {
      state.closed += 1;
    },
    createSocket: (url: string) => new FakeBrowserSocket(url) as unknown as WebSocket,
    createContext,
  };
}

test("browser media: relay capture resamples mic PCM to 24 kHz, holds it until open, and sends frames", async (t) => {
  const restore = installBrowserGlobals();
  t.after(restore);
  const ctx = context();
  const media = openRelayMedia({ url: "ws://relay.test/ws?ticket=t" }, ctx);
  const socket = FakeBrowserSocket.instances.at(-1)!;
  const audio = FakeAudioContext.instances.at(-1)!;
  const capture = audio.processors[0]!;
  assert.ok(capture, "script processor created");

  // Before the socket opens, frames are held (preroll), not sent.
  capture!.feed(0.5);
  assert.equal(socket.sent.length, 0);

  socket.open();
  await tick();
  assert.equal(socket.sent.length, 1, "held frame flushed on open");
  const frame = socket.sent[0]!.data as ArrayBuffer;
  assert.equal(frame.byteLength, (capture!.size / (audio.sampleRate / RELAY_SAMPLE_RATE)) * 2, "resampled to 24 kHz int16");

  capture!.feed(0.5);
  assert.equal(socket.sent.length, 2);
  ctx.muted = true;
  capture!.feed(0.5);
  assert.equal(socket.sent.length, 2, "muted mic sends nothing");

  media.close();
  assert.equal(audio.closed, true);
  assert.equal(ctx.closed, 0, "our own close is not a failure");
});

test("browser media: relay playback schedules provider audio and stops at once on interrupt; a dropped socket reports closed", async (t) => {
  const restore = installBrowserGlobals();
  t.after(restore);
  const ctx = context();
  const media = openRelayMedia({ url: "ws://relay.test/ws?ticket=t" }, ctx);
  const socket = FakeBrowserSocket.instances.at(-1)!;
  const audio = FakeAudioContext.instances.at(-1)!;
  socket.open();
  await tick();

  const pcm = new Uint8Array(floatToInt16(new Float32Array(480).fill(0.5)).buffer);
  socket.receive(pcm.buffer.slice(0));
  socket.receive(pcm.buffer.slice(0));
  await tick();
  assert.equal(audio.started.length, 2, "two playback nodes scheduled");
  assert.ok(audio.started[0]!.started);
  assert.ok(audio.started[1]!.when >= audio.started[0]!.when, "scheduled back to back");

  socket.receive('{"type":"interrupted"}');
  assert.equal(ctx.interrupted, 1);
  assert.ok(audio.started.every((n) => n.stopped), "playback stopped");

  socket.drop();
  assert.equal(ctx.closed, 1, "an unintentional close asks the call to reconnect");
  assert.equal(audio.closed, true);
  media.close();
});

test("browser media: WebRTC prepare builds an offer with the mic track, and connect answers it, plays remote audio and ducks", async (t) => {
  const restore = installBrowserGlobals();
  t.after(restore);
  const adapter = openaiLiveClient({ createContext: () => new FakeAudioContext() as unknown as AudioContext });
  const stream = new FakeStream() as unknown as MediaStream;
  const prepared = await adapter.prepare!(stream);
  const pc = FakePeerConnection.instances.at(-1)!;
  assert.equal(pc.tracks.length, 1);
  assert.equal(pc.tracks[0]![1], stream);
  assert.equal((prepared as { offerSdp: string }).offerSdp, "v=0\r\no=fake offer");

  const ctx = context();
  const media = await adapter.connect({ kind: "webrtc", answer: "v=0\r\nanswer" }, ctx, prepared);
  assert.equal(pc.remoteDescription?.sdp, "v=0\r\nanswer");
  const audio = FakeAudioElement.instances.at(-1)!;
  const remote = new FakeStream();
  pc.receiveTrack(remote);
  (audio as { srcObject: unknown }).srcObject = remote;
  await tick();
  assert.equal(audio.srcObject, remote);
  assert.equal(audio.played, 1);
  assert.equal(ctx.levels.length > 0, true, "levels sampled");
  const monitor = FakeAudioContext.instances.at(-1)!;
  assert.equal(monitor.closed, false);

  pc.fail();
  assert.equal(ctx.closed, 1, "a failed peer connection asks the call to reconnect");
  media.close();
  assert.equal(monitor.closed, true, "level monitor released");
  assert.equal(pc.closed, true);
  assert.equal(audio.paused, true);
});

test("browser media: the openai client refuses a relay connect and the deepgram client refuses a webrtc one", async (t) => {
  const restore = installBrowserGlobals();
  t.after(restore);
  await assert.rejects(openaiLiveClient().connect({ kind: "relay", url: "ws://x" }, context(), null), /SDP answer/);
  await assert.rejects(deepgramClient().connect({ kind: "webrtc", answer: "" }, context(), null), /relay ticket/);
});

test("browser media: mute disables every audio track", async (t) => {
  const restore = installBrowserGlobals();
  t.after(restore);
  const fake = new FakeStream([new FakeTrack(), new FakeTrack()]);
  const stream = fake as unknown as MediaStream;
  applyMute(stream, true);
  assert.ok(fake.tracks.every((tr) => tr.enabled === false));
  applyMute(stream, false);
  assert.ok(fake.tracks.every((tr) => tr.enabled === true));
  const prepared = await preparePeer(stream, false);
  assert.ok(prepared.offerSdp.length > 0);
});
