import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { fakeAdapter } from "../src/adapters/fake.ts";
import { createVoiceClient } from "../src/client.ts";
import { createVoiceHandler, type VoiceHandler } from "../src/handler.ts";
import { relayUrl } from "../src/handler.ts";
import type { CallEvent } from "../src/types.ts";

const SECRET = "sk-provider-key-1234567890";

interface Setup {
  readonly handler: VoiceHandler<{ id: string }>;
  readonly adapter: ReturnType<typeof fakeAdapter>;
  readonly events: CallEvent[];
  readonly tasks: string[];
  readonly undelivered: string[];
  fetch(method: string, path: string, body?: unknown, user?: string | null, headers?: Record<string, string>): Promise<Response>;
}

function setup(options: { adapter?: ReturnType<typeof fakeAdapter>; authorize?: (r: Request) => unknown; maxCallsPerOwner?: number } = {}): Setup {
  const adapter = options.adapter ?? fakeAdapter({ media: "none" });
  const client = createVoiceClient({ adapters: [adapter] });
  const events: CallEvent[] = [];
  const tasks: string[] = [];
  const undelivered: string[] = [];
  const handler = createVoiceClientAndHandler();
  function createVoiceClientAndHandler() {
    return createVoiceHandler<{ id: string }>(client, {
      authorize: (request) => {
        if (options.authorize) return options.authorize(request) as { id: string };
        const user = request.headers.get("x-user");
        if (!user) throw new Response(null, { status: 401 });
        return { id: user };
      },
      session: ({ adapter: name }) => ({ instructions: `You are ${name}.`, history: [{ role: "assistant", text: "Hi there" }] }),
      onTask: (input) => {
        tasks.push(input.request);
        return `Done: ${input.request}`;
      },
      onUndelivered: (input) => {
        undelivered.push(input.result);
      },
      onEvent: (event) => events.push(event),
      secrets: [SECRET],
      timings: { handoffWaitMs: 5, pageGoneMs: 0 },
      maxCallsPerOwner: options.maxCallsPerOwner,
    });
  }
  return {
    handler,
    adapter,
    events,
    tasks,
    undelivered,
    fetch: async (method, path, body, user = "u1", headers = {}) => {
      const request = new Request(`http://app.test${path}`, {
        method,
        headers: { ...(user ? { "x-user": user } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return handler.fetch(request);
    },
  };
}

test("handler: authorize is required and its Response is returned as is", async () => {
  const s = setup();
  const anon = await s.fetch("GET", "/api/voice", undefined, null);
  assert.equal(anon.status, 401);
  const refused = setup({ authorize: () => { throw new Response("no", { status: 403 }); } });
  assert.equal((await refused.fetch("POST", "/api/voice", {}, "u1")).status, 403);
  const weird = setup({ authorize: () => { throw new Error(`${SECRET} boom`); } });
  const r = await weird.fetch("GET", "/api/voice", undefined, "u1");
  assert.equal(r.status, 401);
  assert.ok(!(await r.text()).includes(SECRET));
});

test("handler: config, unknown routes and methods", async () => {
  const s = setup();
  const config = await s.fetch("GET", "/api/voice");
  assert.equal(config.status, 200);
  assert.deepEqual(await config.json(), { adapters: ["fake"], defaultAdapter: "fake", media: { fake: "none" } });
  assert.equal((await s.fetch("PUT", "/api/voice", {})).status, 405);
  assert.equal((await s.fetch("POST", "/api/voice/nope", {})).status, 404);
  assert.equal((await s.fetch("POST", "/api/voice", undefined)).status, 400);
  assert.equal((await s.fetch("POST", "/api/voice", "text")).status, 400);
});

test("handler: start, one call per owner, replace, hang-up from browser and server", async () => {
  const s = setup();
  const started = await s.fetch("POST", "/api/voice", {});
  assert.equal(started.status, 201);
  const body = (await started.json()) as { callId: string; adapter: string; connect: { kind: string }; status: string };
  assert.equal(body.adapter, "fake");
  assert.equal(body.status, "live");
  assert.equal(body.connect.kind, "none");
  assert.equal(s.adapter.controller.lines[0]!.input.session.instructions, "You are fake.");

  const again = await s.fetch("POST", "/api/voice", {});
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { error: { code: string; callId: string } }).error.code, "already_on_call");
  assert.equal(s.adapter.controller.lines[0]!.closed, false);

  const other = await s.fetch("POST", "/api/voice", {}, "u2");
  assert.equal(other.status, 201, "another user may call");

  const replaced = await s.fetch("POST", "/api/voice", { replaceCurrent: true });
  assert.equal(replaced.status, 201);
  assert.equal(s.adapter.controller.lines[0]!.closed, true, "first call ended");

  const callId = ((await replaced.json()) as { callId: string }).callId;
  const hungUp = await s.fetch("POST", "/api/voice/hang-up", { callId });
  assert.deepEqual(await hungUp.json(), { ended: true, callId });
  assert.deepEqual(await (await s.fetch("POST", "/api/voice/hang-up", { callId })).json(), { ended: false, callId: null });
  assert.equal(await s.handler.calls.end(callId), false);
  assert.equal(s.handler.calls.active().length, 1, "u2's call remains");
  await s.handler.calls.stop("server_stop");
  assert.equal(s.handler.calls.active().length, 0);
  assert.ok(s.events.some((e) => e.type === "ended" && e.reason === "server_stop"));
});

test("handler: an unknown adapter is a validation error; a provider failure maps to HTTP and hides the key", async () => {
  const s = setup();
  const bad = await s.fetch("POST", "/api/voice", { adapter: "nope" });
  assert.equal(bad.status, 400);

  const leaky = fakeAdapter({ name: "leaky" });
  leaky.open = async () => {
    const { VoiceAdapterError } = await import("../src/errors.ts");
    throw new VoiceAdapterError({ adapter: "leaky", code: "bad_key", message: `provider said ${SECRET}` });
  };
  const t = setup({ adapter: leaky });
  const res = await t.fetch("POST", "/api/voice", {});
  assert.equal(res.status, 409);
  const json = (await res.json()) as { error: { code: string; adapter: string; message: string } };
  assert.equal(json.error.code, "bad_key");
  assert.equal(json.error.adapter, "leaky");
  assert.ok(!json.error.message.includes(SECRET));
  assert.equal(t.handler.calls.active().length, 0);
});

test("handler: every later request is checked against the call's owner", async () => {
  const s = setup();
  const { callId } = (await (await s.fetch("POST", "/api/voice", {})).json()) as { callId: string };
  assert.equal((await s.fetch("POST", "/api/voice/redial", { callId }, "u2")).status, 403);
  assert.equal((await s.fetch("POST", "/api/voice/hang-up", { callId }, "u2")).status, 403);
  assert.equal((await s.fetch("GET", `/api/voice?callId=${callId}`, undefined, "u2")).status, 403);
  assert.equal((await s.fetch("POST", "/api/voice/redial", { callId: "nope" })).status, 404);
  assert.equal((await s.fetch("GET", "/api/voice?callId=nope")).status, 404);
  const own = await s.fetch("POST", "/api/voice/redial", { callId });
  assert.equal(own.status, 200);
  assert.equal(((await own.json()) as { connect: { kind: string } }).connect.kind, "none");
  await s.handler.calls.stop();
});

test("handler: the event stream starts with a snapshot and then carries captions, state and the end", async () => {
  const s = setup();
  const { callId } = (await (await s.fetch("POST", "/api/voice", {})).json()) as { callId: string };
  const res = await s.fetch("GET", `/api/voice?callId=${callId}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const readSome = async () => {
    const { value } = await reader.read();
    text += decoder.decode(value, { stream: true });
  };
  await readSome();
  const first = text.split("\n\n")[0]!;
  assert.match(first, /^data: \{"type":"snapshot"/);
  s.adapter.controller.hear("Hello there");
  s.adapter.controller.task("Do it");
  for (let i = 0; i < 12 && (text.match(/"type":"state"/g)?.length ?? 0) < 2; i++) await readSome();
  assert.match(text, /"type":"caption"/);
  assert.match(text, /"working":true/);
  assert.match(text, /"working":false/);
  assert.deepEqual(s.tasks, ["Do it"]);
  await s.handler.calls.end(callId, "idle");
  await readSome();
  assert.match(text, /"type":"ended","callId":"[^"]+","reason":"idle"/);
  await reader.cancel();
});

test("handler: relay adapters hand out one-time tickets and the relay carries audio and interruption both ways", async () => {
  const s = setup({ adapter: fakeAdapter({ media: "relay" }) });
  const server = await new Promise<Server>((resolve) => {
    const created = createServer((_req, res) => res.end());
    created.listen(0, "127.0.0.1", () => resolve(created));
  });
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const started = await s.handler.fetch(
    new Request(`${origin}/api/voice`, { method: "POST", headers: { "x-user": "u1", "content-type": "application/json" }, body: "{}" }),
  );
  assert.equal(started.status, 201);
  const body = (await started.json()) as { callId: string; connect: { kind: string; url: string } };
  assert.equal(body.connect.kind, "relay");
  const url = new URL(body.connect.url);
  assert.equal(url.pathname, "/api/voice/ws");

  const relay = s.handler.attach(server);
  try {
    const ws = new WebSocket(url, { origin });
    const frames: Array<{ text?: string; bytes?: number }> = [];
    ws.binaryType = "nodebuffer";
    ws.on("message", (data, isBinary) => frames.push(isBinary ? { bytes: (data as Buffer).length } : { text: String(data) }));
    await new Promise<void>((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(frames[0], { text: '{"type":"ready"}'});
    ws.send(Buffer.alloc(480));
    s.adapter.controller.interrupt();
    (s.adapter.controller as unknown as { pushAudio(chunk: Uint8Array): void });
    const line = s.adapter.controller.lines[0]!;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(line.audioIn, 480, "browser audio reached the line");
    assert.ok(frames.some((f) => f.text === '{"type":"interrupted"}'));
    assert.deepEqual(line.signals, ["interrupted"]);

    // The ticket is spent: a second connection is refused.
    const second = new WebSocket(url, { origin });
    const refused = await new Promise<number>((resolve) => second.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
    assert.equal(refused, 401);

    // A ticket from another origin is refused too.
    const s2 = setup({ adapter: fakeAdapter({ media: "relay" }) });
    const started2 = await s2.handler.fetch(new Request(`${origin}/api/voice`, { method: "POST", headers: { "x-user": "u1" }, body: "{}" }));
    const url2 = new URL(((await started2.json()) as { connect: { url: string } }).connect.url);
    const cross = new WebSocket(url2, { origin: "http://evil.test" });
    const crossStatus = await new Promise<number>((resolve) => cross.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
    assert.equal(crossStatus, 403);

    ws.close();
  } finally {
    relay.close();
    server.close();
  }
});

test("handler: relayUrl follows the request scheme", () => {
  assert.equal(relayUrl(new Request("https://app.test/api/voice"), "/api/voice", "t 1"), "wss://app.test/api/voice/ws?ticket=t%201");
});
