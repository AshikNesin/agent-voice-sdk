# @ashiknesin/voice-agent-sdk

**Add realtime voice to the AI agent you already have.**

The voice provider listens and speaks. Your server owns the call, and your agent keeps its own model, tools, memory and permissions. Change the provider by changing the adapter setup; nothing else moves.

[![npm](https://img.shields.io/npm/v/@ashiknesin/voice-agent-sdk)](https://www.npmjs.com/package/@ashiknesin/voice-agent-sdk)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![tests](https://img.shields.io/badge/tests-91%20passing-brightgreen)](./tests)

| | |
| --- | --- |
| **One server API, one hook** | Same `createVoiceHandler` and `useVoiceAgent` for every provider. |
| **Your agent stays the brain** | Each hand-off reaches `onTask` exactly once, with the user's words and an abort signal. |
| **Survives bad lines** | A dropped call reconnects with its history and replays only replies the provider never took. |
| **Thin** | One runtime dependency (`ws`). No telemetry. Provider keys never reach the browser. |
| **Testable** | A fake adapter plays scripted calls: no key, no microphone, no bill. |

![A call in progress](docs/screenshots/call-transcript.png)

## Quick start

```bash
npm install @ashiknesin/voice-agent-sdk
```

**1. Choose providers on the server**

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
  // Only tried when OpenAI definitely started no call, so a fallback can never bill twice.
  fallback: { adapters: ["deepgram"] },
});
```

**2. Connect your agent**

```ts
// calls.ts
import { createVoiceHandler } from "@ashiknesin/voice-agent-sdk/server";
import { voice } from "./voice";

export const calls = createVoiceHandler(voice, {
  authorize: (request) => requireUser(request),          // required
  session: ({ user }) => ({
    instructions: "You are the voice of Acme's assistant. Keep replies short.",
    history: await recentMessages(user.id),
  }),
  onTask: async ({ request, call, user, signal }) => {
    call.context("The assistant is working on it.");     // known, not spoken
    return myAgent.run(request, { userId: user.id, signal }); // returned text is spoken
  },
  onUndelivered: ({ result, reason }) => log.warn({ reason }, result),
});

// Mount `calls.fetch(request)` at `calls.endpoint` (default /api/voice) and below.
// On a Node http.Server, also call `calls.attach(server)` for the audio relay.
```

**3. Add the hook**

```tsx
import { useVoiceAgent } from "@ashiknesin/voice-agent-sdk/react";
import { openaiLiveClient } from "@ashiknesin/voice-agent-sdk/openai/client";
import { deepgramClient } from "@ashiknesin/voice-agent-sdk/deepgram/client";

const adapters = [openaiLiveClient(), deepgramClient()]; // module level

export function CallButton() {
  const call = useVoiceAgent({ endpoint: "/api/voice", adapters });

  if (call.status === "idle") {
    return <button onClick={() => call.start()}>Call</button>;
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

The server picks the adapter; the page follows. `status` is `idle`, `connecting`, `listening`, `speaking`, `working`, `standby` or `reconnecting`. Levels are read with `getLevels()` on demand, never pushed into React state.

## How it fits

![Your server owns the call; audio takes the path each provider needs](docs/architecture.svg)

OpenAI GPT-Live carries audio straight from the browser over WebRTC, with a server sideband for speaking and context. Deepgram has no browser credential, so its audio passes through a relay on your server. Both become the same events, the same `onTask`, the same reconnect path.

## Screenshots

From the example app (`npm run example`), on the fake adapter:

| Idle | Working — the agent is on it |
| --- | --- |
| ![Idle](docs/screenshots/call-idle.png) | ![Working](docs/screenshots/call-working.png) |

| Listening | Muted |
| --- | --- |
| ![Listening](docs/screenshots/call-transcript.png) | ![Muted](docs/screenshots/call-muted.png) |

## Adapters

| | OpenAI GPT-Live | Deepgram Voice Agent | Fake |
| --- | --- | --- | --- |
| Import | `…/openai` | `…/deepgram` | `…/fake` |
| Audio | Browser ↔ OpenAI (WebRTC) | Browser ↔ your relay ↔ Deepgram | none |
| Hand-off | Client delegation | Client function with the user's words | Scripted |
| Standby | Native pause | Closes the billed line, wakes on speech | Scripted |
| Status | 0.1 | 0.1 | 0.1 |

ElevenLabs Agents and browser-controlled mode are planned for 0.2; Vapi and Retell for 0.3. OpenAI Realtime and Gemini Live are covered well by TanStack AI and the Vercel AI SDK and are not planned.

## Testing

```ts
import { fakeAdapter } from "@ashiknesin/voice-agent-sdk/fake";
import { fakeClient } from "@ashiknesin/voice-agent-sdk/fake/client";

const fake = fakeAdapter({ script: [{ say: "Hi!" }, { hear: "Book a flight" }, { task: true, request: "Book a flight" }] });
// ... start a call, then:
fake.controller.drop("network"); // the line goes; the SDK reconnects
```

Every adapter, including the fake, passes the same [shared test suite](./tests/adapters/suite.ts). `fakeClient()` needs no microphone, so a call UI can be tested in a browser without audio.

## Documentation

- [Server API](./docs/server.md) — `createVoiceHandler` options, routes, error codes, call registry
- [Browser API](./docs/browser.md) — the hook, the controller, statuses, microphone errors
- [Adapters](./docs/adapters.md) — options, per-call `native` settings, and how to write one
- [Security](./docs/security.md) — what the provider can and cannot do
- [Example](./examples/node/server.ts) — a complete call in one file

## Releasing

```bash
npm run release     # bumps the patch version, pushes main and the v* tag
```

The tag triggers [the Release workflow](./.github/workflows/release.yml), which runs the checks and publishes with provenance through npm trusted publishing — no token in CI. It needs the one-time trusted-publisher setup described in the workflow file.

## Development

```bash
npm install
npm run check     # tsc --noEmit
npm test          # node --test, TypeScript stripped natively (Node 22+)
npm run build     # tsdown → dist, then a guard that no server code reaches the browser entry
npm run example   # a complete call on http://localhost:8787 with the fake adapter
```

MIT
