// A complete voice call in one file, with no provider key, no microphone and no bill:
// the fake adapter plays the provider on the server and the fake client stands in for
// the browser's audio path. Run with `npm run example`, open http://localhost:8787,
// press Call, then type into the server terminal to speak as the "user".
//
// Swap the two `fake` lines for the commented OpenAI/Deepgram ones and the same
// page places a real call: the server picks the adapter, the browser follows.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createVoiceClient } from "../../src/client.ts";
import { createVoiceHandler } from "../../src/handler.ts";
import { fakeAdapter } from "../../src/adapters/fake.ts";
// import { openaiLive } from "../../src/adapters/openai.ts";
// import { deepgram } from "../../src/adapters/deepgram.ts";

const PORT = Number(process.env.PORT ?? 8787);

const fake = fakeAdapter({ name: "fake", script: [{ say: "Hi! Ask me to do something." }] });

const voice = createVoiceClient({
  adapters: [
    fake,
    // openaiLive({ apiKey: process.env.OPENAI_API_KEY! }),
    // deepgram({ apiKey: process.env.DEEPGRAM_API_KEY! }),
  ],
  defaultAdapter: "fake",
  // Fallback only runs when OpenAI definitely did not start a call (bad key, no credit, rate limit).
  fallback: { adapters: [] },
});

const calls = createVoiceHandler<{ id: string; name: string }>(voice, {
  authorize: (request) => ({ id: "demo-user", name: "Demo" }), // replace with your session check
  session: ({ user }) => ({
    instructions: `You are the voice of ${user.name}'s assistant. Keep replies short and plain.`,
    history: [{ role: "assistant", text: "Earlier today the user asked about the weather." }],
  }),
  // This is your existing agent. It gets the user's words and returns what to say.
  onTask: async ({ request, call, signal }) => {
    call.context(`The assistant is working on: ${request}`); // known, not spoken (where supported)
    await new Promise((r) => setTimeout(r, 800));
    if (signal.aborted) return;
    console.log(`\n[agent] handled: ${request}`);
    return `Done. I took care of: ${request}.`;
  },
  onUndelivered: ({ result, reason }) => console.log(`[agent] reply never heard (${reason}): ${result}`),
  onEvent: (event) => {
    if (event.type === "caption") process.stdout.write(`[${event.line.speaker}] ${event.line.text}\n`);
    if (event.type === "ended") console.log(`[call] ${event.message}`);
  },
  standby: { wakeToSpeak: false },
});

// Let the terminal "be" the user's microphone: type a line and the fake provider hears it.
const rl = createInterface({ input: process.stdin, output: process.stdout });
process.stdout.write("Type a line to speak into the call, or :drop / :standby / :awake to test the line.\n> ");
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  if (text === ":drop") fake.controller.drop("network");
  else if (text === ":standby") fake.controller.standby();
  else if (text === ":awake") fake.controller.awake();
  else fake.controller.hear(text);
  process.stdout.write("> ");
});

function toRequest(req: IncomingMessage): Promise<Request> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(",") : v);
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks);
      resolve(new Request(`http://${req.headers.host ?? "localhost"}${req.url}`, { method, headers, body }));
    });
    req.on("error", reject);
  });
}

const MIME: Record<string, string> = { ".js": "text/javascript", ".d.ts": "text/plain", ".html": "text/html" };

const server = createServer(async (req, res) => {
  const url = req.url ?? "/";
  if (url === "/" || url === "/index.html") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(PAGE);
  }
  if (url.startsWith("/sdk/")) {
    try {
      const file = await readFile(new URL(`../../dist/${url.slice(5)}`, import.meta.url));
      res.writeHead(200, { "content-type": MIME[url.slice(url.lastIndexOf("."))] ?? "text/plain" });
      return res.end(file);
    } catch {
      res.writeHead(404);
      return res.end("Run `npm run build` first.");
    }
  }
  if (url.startsWith("/api/voice")) {
    const response = await calls.fetch(await toRequest(req));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) {
      await response.body.pipeTo(new WritableStream({ write: (chunk) => void res.write(chunk), close: () => void res.end() }));
      return;
    }
    return res.end();
  }
  res.writeHead(404);
  res.end();
});

// Needed only when an adapter relays audio through this server (Deepgram).
const relay = calls.attach(server);

server.listen(PORT, () => {
  console.log(`Voice demo on http://localhost:${PORT}  (handler at ${calls.endpoint})`);
  console.log("Routes: POST /api/voice · POST /api/voice/redial · POST /api/voice/hang-up · GET /api/voice?callId= (SSE) · WS /api/voice/ws");
});

process.on("SIGINT", async () => {
  rl.close();
  await calls.calls.stop("server_stop");
  relay.close();
  server.close();
  process.exit(0);
});

const PAGE = `<!doctype html>
<html><body style="font-family:system-ui;max-width:560px;margin:3rem auto">
<h1>Voice call</h1>
<p id="status">idle</p>
<p id="error" style="color:#b00"></p>
<button id="call">Call</button> <button id="mute" disabled>Mute</button> <button id="hang" disabled>Hang up</button>
<ul id="log" style="list-style:none;padding:0"></ul>
<script type="module">
  import { createVoiceCall } from "/sdk/browser.js";
  import { fakeClient } from "/sdk/fakeClient.js";
  // For real calls: import { openaiLiveClient } from "/sdk/openaiClient.js"; import { deepgramClient } from "/sdk/deepgramClient.js";
  const adapters = [fakeClient()];
  const call = createVoiceAgent({ endpoint: "/api/voice", adapters });
  function createVoiceAgent(opts) { return createVoiceCall(opts); }
  const $ = (id) => document.getElementById(id);
  const render = () => {
    const s = call.getState();
    $("status").textContent = s.status + (s.muted ? " (muted)" : "") + " · levels " + JSON.stringify(call.getLevels());
    $("error").textContent = s.error ? s.error.message : s.warning ?? "";
    $("call").disabled = s.status !== "idle";
    $("mute").disabled = $("hang").disabled = s.status === "idle";
    $("mute").textContent = s.muted ? "Unmute" : "Mute";
  };
  call.subscribe(render);
  $("call").onclick = () => call.start();
  $("hang").onclick = () => call.end();
  $("mute").onclick = () => call.toggleMute();
  let lastText = "";
  const paint = () => {
    const text = call.getState().transcript.map((l) => (l.speaker === "user" ? "You: " : "Bot: ") + l.text).join("\n");
    if (text !== lastText) { lastText = text; $("log").replaceChildren(...text.split("\n").filter(Boolean).map((t) => { const li = document.createElement("li"); li.textContent = t; return li; })); }
    render();
    requestAnimationFrame(paint);
  };
  requestAnimationFrame(paint);
</script></body></html>`;
