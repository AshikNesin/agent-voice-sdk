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

const SCRIPTED = process.env.SCRIPTED === "1";
const fake = fakeAdapter({ name: "fake", script: [{ say: SCRIPTED ? "Hi! What can I do for you today?" : "Hi! Ask me to do something." }] });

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
    await new Promise((r) => setTimeout(r, Number(process.env.AGENT_DELAY_MS ?? (SCRIPTED ? 2_500 : 800))));
    if (signal.aborted) return;
    console.log(`\n[agent] handled: ${request}`);
    return `Done. I took care of: ${request}.`;
  },
  onUndelivered: ({ result, reason }) => console.log(`[agent] reply never heard (${reason}): ${result}`),
  onEvent: (event) => {
    if (event.type === "caption") process.stdout.write(`[${event.line.speaker}] ${event.line.text}\n`);
    if (event.type === "ended") console.log(`[call] ${event.message}`);
    if (SCRIPTED && event.type === "state" && event.status === "live" && !event.working && timers.length === 0) playScript();
  },
  standby: { wakeToSpeak: false },
});

// SCRIPTED=1: play a short conversation once per call, for screenshots and demos.
const timers: ReturnType<typeof setTimeout>[] = [];
function playScript() {
  const at = (ms: number, step: () => void) => timers.push(setTimeout(() => void step(), ms));
  at(1_500, () => fake.controller.hear("Can you check tomorrow's weather in Lisbon and put it in my calendar?"));
  at(3_500, () => fake.controller.task("Check tomorrow's weather in Lisbon and add it to my calendar"));
  at(9_000, () => fake.controller.hear("Thanks. How long will the walk to the venue take?"));
  at(12_000, () => fake.controller.task("How long is the walk to the venue"));
  at(20_000, () => {
    for (const t of timers) clearTimeout(t);
    timers.length = 0;
  });
}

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
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  if (path === "/" || path === "/index.html") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(PAGE);
  }
  if (path.startsWith("/sdk/")) {
    try {
      const file = await readFile(new URL(`../../dist/${path.slice(5)}`, import.meta.url));
      res.writeHead(200, { "content-type": MIME[path.slice(path.lastIndexOf("."))] ?? "text/plain", "cache-control": "no-cache" });
      return res.end(file);
    } catch {
      res.writeHead(404);
      return res.end("Run `npm run build` first.");
    }
  }
  if (path.startsWith(calls.endpoint)) {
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
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Voice call · @ashiknesin/voice-agent-sdk</title>
<style>
  :root { color-scheme: light dark; --fg:#1a1a1a; --muted:#6b7280; --card:#fff; --bg:#f6f7f9; --line:#e5e7eb; --user:#2563eb; --user-fg:#fff; --bot:#eef2ff; --ok:#16a34a; --warn:#d97706; --err:#dc2626; }
  @media (prefers-color-scheme: dark) { :root { --fg:#f3f4f6; --muted:#9ca3af; --card:#111827; --bg:#0b0f19; --line:#1f2937; --user:#3b82f6; --user-fg:#fff; --bot:#1f2937; } }
  * { box-sizing:border-box; }
  body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--fg); }
  main { max-width:520px; margin:6vh auto; padding:0 16px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:24px; box-shadow:0 1px 2px rgba(0,0,0,.04); }
  h1 { font-size:18px; margin:0 0 4px; }
  .sub { color:var(--muted); font-size:13px; margin:0 0 20px; }
  .status { display:flex; align-items:center; gap:10px; font-size:15px; font-weight:600; text-transform:capitalize; }
  .dot { width:10px; height:10px; border-radius:50%; background:var(--muted); }
  .dot.live { background:var(--ok); box-shadow:0 0 0 4px color-mix(in srgb, var(--ok) 20%, transparent); }
  .dot.busy { background:var(--warn); }
  .meter { height:4px; background:var(--line); border-radius:2px; margin:14px 0 20px; overflow:hidden; }
  .meter > i { display:block; height:100%; width:0%; background:var(--ok); transition:width .08s linear; }
  .row { display:flex; gap:10px; }
  button { font:inherit; font-weight:600; border-radius:999px; padding:12px 20px; border:1px solid var(--line); background:var(--card); color:var(--fg); cursor:pointer; }
  button.primary { background:var(--user); color:var(--user-fg); border-color:transparent; }
  button.danger { background:var(--err); color:#fff; border-color:transparent; }
  button:disabled { opacity:.45; cursor:default; }
  #error { color:var(--err); font-size:13px; min-height:1em; margin:12px 0 0; }
  ul { list-style:none; padding:0; margin:20px 0 0; display:flex; flex-direction:column; gap:8px; }
  li { max-width:85%; padding:10px 14px; border-radius:14px; font-size:15px; line-height:1.4; white-space:pre-wrap; }
  li.user { align-self:flex-end; background:var(--user); color:var(--user-fg); border-bottom-right-radius:4px; }
  li.assistant { align-self:flex-start; background:var(--bot); border-bottom-left-radius:4px; }
  .empty { color:var(--muted); font-size:13px; text-align:center; padding:20px 0; }
  code { font-size:12px; background:var(--bot); padding:2px 6px; border-radius:4px; }
</style>
</head>
<body>
<main class="card">
  <h1>Voice call</h1>
  <p class="sub">Your agent on the server · <code id="adapter">–</code> · <span id="timer">0:00</span></p>
  <div class="status"><span class="dot" id="dot"></span><span id="status">idle</span><span id="muted" style="display:none;color:var(--muted);font-weight:400">· muted</span></div>
  <div class="meter"><i id="level"></i></div>
  <div class="row">
    <button class="primary" id="call">Call</button>
    <button id="mute" disabled>Mute</button>
    <button class="danger" id="hang" disabled>Hang up</button>
  </div>
  <p id="error"></p>
  <ul id="log"><li class="empty" id="empty">Press Call to start. This demo uses the fake adapter, so no microphone is needed.</li></ul>
</main>
<script type="module">
  import { createVoiceCall } from "/sdk/browser.js";
  import { fakeClient } from "/sdk/fakeClient.js";
  // For real calls: import { openaiLiveClient } from "/sdk/openaiClient.js"; import { deepgramClient } from "/sdk/deepgramClient.js";
  const adapters = [fakeClient()];
  const call = createVoiceCall({ endpoint: "/api/voice", adapters });
  const $ = (id) => document.getElementById(id);
  const start = () => $("timer").textContent = "0:00";
  setInterval(() => { const s = call.getState(); if (!s.startedAt) return; const sec = Math.floor((Date.now() - s.startedAt) / 1000); $("timer").textContent = Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0"); }, 500);
  let lastText = "";
  const render = () => {
    const s = call.getState();
    $("status").textContent = s.status;
    $("dot").className = "dot" + (s.status === "listening" || s.status === "speaking" ? " live" : s.status === "working" || s.status === "reconnecting" || s.status === "connecting" ? " busy" : "");
    $("muted").style.display = s.muted ? "" : "none";
    $("adapter").textContent = s.adapter ?? "–";
    $("call").disabled = s.status !== "idle";
    $("mute").disabled = $("hang").disabled = s.status === "idle";
    $("mute").textContent = s.muted ? "Unmute" : "Mute";
    $("error").textContent = s.error ? s.error.message : s.warning ?? "";
    const text = s.transcript.map((l) => l.speaker + "|" + l.text).join(String.fromCharCode(10));
    if (text !== lastText) {
      lastText = text;
      const items = s.transcript.map((l) => { const li = document.createElement("li"); li.className = l.speaker; li.textContent = l.text; return li; });
      $("log").replaceChildren(...(items.length ? items : [$("empty")]));
    }
  };
  call.subscribe(render);
  $("call").onclick = () => { start(); void call.start(); };
  $("hang").onclick = () => void call.end();
  $("mute").onclick = () => call.toggleMute();
  const paint = () => { const l = call.getLevels(); $("level").style.width = Math.round(Math.max(l.mic, l.bot) * 100) + "%"; requestAnimationFrame(paint); };
  requestAnimationFrame(paint);
  render();
</script>
</body></html>`;
