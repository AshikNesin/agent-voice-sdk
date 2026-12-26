# @ashiknesin/voice-agent-sdk

**Add realtime voice to the AI agent you already have.**

The voice provider listens and speaks. Your server owns the call, and your agent keeps its model, tools, memory and permissions. Swap the provider by changing the adapter setup; the rest of your code does not move.

- One server API and one React hook, the same for every provider.
- Thin adapters over each provider's HTTP and WebSocket APIs. One runtime dependency (`ws`).
- Hand-offs reach your agent **exactly once**, with the user's words, even across a reconnect.
- A dropped line reconnects with its history and replays only replies the provider never took.
- Keys never reach the browser. Unsupported options fail before any network call.
- A fake adapter plays scripted calls in tests: no key, no microphone, no bill.

```bash
npm install @ashiknesin/voice-agent-sdk
```

## Server

```ts
// voice.ts
import { createVoiceClient } from "@ashiknesin/voice-agent-sdk";
import { openaiLive } from "@ashiknesin/voice-agent-sdk/openai";
import { deepgram } from "@ashiknesin/voice-agent-sdk/deepgram";

export const voice = createVoiceClient({
  adapters: [
    openaiLive({ apiKey: process.env.OPENAI_API_KEY! }),
    deepgram({ apiKey: process.env.DEEPGRAM_API_KEY! }),
  ],
  defaultAdapter: "openai",
  // Tried only when OpenAI definitely did not start a call (bad key, no credit, rate limit),
  // so a fallback can never create a second billed call.
  fallback: { adapters: ["deepgram"] },
});
```

```ts
// calls.ts
import { createVoiceHandler } from "@ashiknesin/voice-agent-sdk/server";
import { voice } from "./voice";

export const calls = createVoiceHandler(voice, {
  authorize: (request) => requireUser(request),            // required; throw a Response to refuse
  session: ({ user, adapter }) => ({
    instructions: "You are the voice of Acme's assistant. Keep replies short.",
    history: await recentMessages(user.id),
    native: adapter === "openai" ? { voice: "marin" } : { voice: "flux-kit-en", greeting: "Hi! How can I help?" },
  }),
  onTask: async ({ request, call, user, signal }) => {
    call.context("The assistant is working on it.");       // known, not spoken (where supported)
    return myAgent.run(request, { userId: user.id, signal }); // returned text is spoken
  },
  onUndelivered: ({ result, reason }) => log.warn({ reason }, result), // never heard by the user
  secrets: [process.env.OPENAI_API_KEY!, process.env.DEEPGRAM_API_KEY!],
});

// Mount `calls.fetch(request)` at `calls.endpoint` (default /api/voice) and below it.
// For a Node http.Server, also call `calls.attach(server)`; it adds the audio relay
// WebSocket that relay adapters (Deepgram) need.
```

`calls.fetch` is a standard `Request → Response` handler. Routes:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/voice` | Adapters and which one is the default |
| `POST` | `/api/voice` | Start a call. Body `{ adapter?, offer?, offers?, replaceCurrent? }` → `{ callId, adapter, connect, startedAt }` |
| `POST` | `/api/voice/redial` | Reconnect a dropped line. Body `{ callId, offer?, reason?: "wake" }` |
| `POST` | `/api/voice/hang-up` | Body `{ callId? }`; with no id, ends the caller's call |
| `GET` | `/api/voice?callId=` | Server-sent events: snapshot, captions, state, redial, ended |
| `WS` | `/api/voice/ws?ticket=` | Audio relay, one ticket per connection, 30 s expiry |

`calls.calls` lists active calls and ends them from the server (`end(callId)`, `stop()`).

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `standby` | `"on"` | `"off"` keeps the line awake. `{ wakeToSpeak: true }` reconnects a paused line when a task result arrives, so it is spoken at once. |
| `cancelTasksOnHangUp` | `false` | Abort the `signal` passed to `onTask` when the call ends. |
| `timings.handoffWaitMs` | `700` | Quiet time after the user stops talking before a hand-off is dispatched. Two hand-offs inside the window merge. |
| `timings.idleMs` | `300000` | Silence that ends a call. Paused while work runs. |
| `timings.reconnectWindowMs` / `maxReconnectAttempts` | `60000` / `5` | Reconnect budget per drop. |
| `timings.pageGoneMs` | `30000` | How long the browser may be gone before the call ends. `0` disables. |
| `maxCallsPerOwner` | `1` | Calls one user may have at once. |
| `ownerKey` | `user.id` | Ties calls to their owner; every later request is checked against it. |
| `endpoint` | `"/api/voice"` | |

### Errors

Every failure the SDK raises in app code is a `VoiceError` with a `code`. Over HTTP they arrive as `{ error: { code, message, adapter? } }`.

| Class | Codes | Meaning |
| --- | --- | --- |
| `VoiceValidationError` | `validation` | An option or `native` field the adapter cannot honour. Thrown before any network call; HTTP 400. |
| `VoiceAdapterError` | `bad_key` · `no_credit` · `rate_limited` · `session_limit` · `connection_failed` · `refused` · `provider_error` | Provider failure with the adapter name and the original `cause`. `started` is `false` only when no billable session began; that is what makes fallback safe. HTTP 409 / 402 / 429 / 502. |
| `VoiceMicError` | `permission_denied` · `no_device` · `busy` · `unsupported` | The browser could not open the microphone. |

Messages are scrubbed of `secrets` and of key-shaped strings.

## Browser

```tsx
import { useVoiceAgent } from "@ashiknesin/voice-agent-sdk/react";
import { openaiLiveClient } from "@ashiknesin/voice-agent-sdk/openai/client";
import { deepgramClient } from "@ashiknesin/voice-agent-sdk/deepgram/client";

const adapters = [openaiLiveClient(), deepgramClient()]; // module level, so the hook keeps one controller

export function CallButton() {
  const call = useVoiceAgent({ endpoint: "/api/voice", adapters });

  if (call.status === "idle") {
    return (
      <>
        <button onClick={() => call.start()}>Call</button>
        {call.error && <p>{call.error.message}</p>}
      </>
    );
  }
  return (
    <>
      <p>{call.status}</p>
      <button onClick={call.toggleMute}>{call.muted ? "Unmute" : "Mute"}</button>
      <button onClick={() => call.end()}>Hang up</button>
      <ol>{call.transcript.map((l) => <li key={l.id}>{l.speaker}: {l.text}</li>)}</ol>
    </>
  );
}
```

The hook returns `status`, `callId`, `adapter`, `muted`, `transcript`, `error`, `warning`, `startedAt`, and the controls `start`, `end`, `toggleMute`, `setMute`, `getLevels`, `getMeters`. `react` is an optional peer dependency; `createVoiceCall` from `@ashiknesin/voice-agent-sdk/browser` is the same controller without React.

`status` is one of `idle`, `connecting`, `listening`, `speaking`, `working`, `standby`, `reconnecting`. Audio levels are read on demand with `getLevels()` so a page never re-renders many times a second.

The page only prepares what its adapters need: an SDP offer for WebRTC adapters, nothing for relay ones. The server chooses the adapter, and the page follows. If it has no browser adapter for the server's choice, the call ends with a clear error.

## Testing with the fake adapter

```ts
import { fakeAdapter } from "@ashiknesin/voice-agent-sdk/fake";
import { fakeClient } from "@ashiknesin/voice-agent-sdk/fake/client";

const fake = fakeAdapter({ script: [{ say: "Hi!" }, { hear: "Book a flight" }, { task: true, request: "Book a flight" }] });
const voice = createVoiceClient({ adapters: [fake] });
// ... start a call through the handler, then:
fake.controller.drop("network");  // the line goes; the SDK reconnects
fake.controller.standby();        // the provider pauses
fake.controller.refuseNextSay();  // the next reply is refused, so it is reported undelivered
```

The fake implements the same contract as the real adapters and passes the same shared test suite (`tests/adapters/suite.ts`). `fakeClient()` needs no microphone, so a call UI can be tested in a browser without audio.

## Adapters

| | OpenAI GPT-Live | Deepgram Voice Agent |
| --- | --- | --- |
| Import | `…/openai` | `…/deepgram` |
| Audio path | Browser ↔ OpenAI over WebRTC | Browser ↔ your server ↔ Deepgram over WebSocket |
| Options | `apiKey`, `model` (`gpt-live-1.2`), `voice` (`marin`), `speechEagerness` (`medium`), `idleTimeoutS` (20) | `apiKey`, `sleepAfterMs` (60 s), `wakeLevel`, `keepAliveMs` |
| `session.native` | `voice`, `speechEagerness` | `voice` (`flux-kit-en`), `speechEagerness`, `think`, `greeting` |
| Standby | Native pause. Text cannot wake it; use `standby: { wakeToSpeak: true }` to reconnect and speak. | The adapter closes the billed socket after `sleepAfterMs` quiet and reopens it when the server speaks or the microphone gets loud. |
| Silent context | `session.thinking.append` | Approximated with a replacing prompt line |
| Hand-off | Client delegation, words from the transcript | Client function `delegate_to_bot` with the user's words |

Both adapters accept `fetch` and `createSocket` for tests, and every event carries the provider's original payload as `raw`.

### Writing an adapter

Implement `VoiceAdapter` from the root entry: `name`, `mode` (`"server"`), `media` (`"webrtc"`, `"relay"` or `"none"`), `capabilities`, an optional `validate(session)` that throws `VoiceValidationError`, and `open(input)` returning a `CallLine`. The line emits `started`, `heard`, `said`, `interrupted`, `task`, `usage`, `standby`, `awake`, `error` and `closed`; implements `say` resolving `"accepted" | "refused" | "unknown"`, optional `context` and `instruct`, `undelivered()` for replies the provider never took, and `close()`. Run `adapterSuite(name, harness)` from the tests against it. Browser-controlled mode and hosted agents (ElevenLabs) are planned for 0.2.

## Security

- `authorize` is required. Every request after start is checked against the call's owner.
- Provider keys stay on the server. Relay tickets are one-time, bound to the call, expire in 30 s, and the relay checks `Origin`.
- **A spoken "yes" is not permission.** The voice provider is an untrusted third party that only listens and speaks. Approvals and permissions stay in your agent.
- The server-controlled mode needs a long-running Node process that holds the provider connection. Serverless hosts are out of scope for 0.1.

## Development

```bash
npm install
npm run check     # tsc --noEmit
npm test          # node --test, with TypeScript stripped natively (Node 22+)
npm run build     # tsdown → dist
npm run example   # a complete call on http://localhost:8787 with the fake adapter
```

No runtime dependencies except `ws`. No telemetry.

MIT
