# Browser API

## `useVoiceAgent(options)` — `@ashiknesin/voice-agent-sdk/react`

```ts
const call = useVoiceAgent({
  endpoint: "/api/voice",
  adapters: [openaiLiveClient(), deepgramClient()],  // module level, so the hook keeps one controller
  fetch?,            // add one to attach headers; cookies are sent automatically same-origin
});
```

Returns the state plus the controls:

| Field | Meaning |
| --- | --- |
| `status` | `idle` · `connecting` · `listening` · `speaking` · `working` · `standby` · `reconnecting` |
| `callId`, `adapter`, `startedAt` | Set once the call is live. |
| `muted` | Local microphone state. |
| `transcript` | `{ id, speaker: "user" \| "assistant", text, at }[]`, newest last. |
| `error` | `{ code, message }` when the call could not start or ended badly. Cleared on the next start. |
| `warning` | Non-fatal messages: a provider error, why a call ended. |
| `start({ adapter?, replaceCurrent? })`, `end()`, `toggleMute()`, `setMute(m)` | Controls. `start` while on a call is refused unless `replaceCurrent`. |
| `getLevels()` | Latest `{ mic, bot }` RMS levels, 0–1. Read on demand (e.g. from `requestAnimationFrame`); they never trigger a render. |
| `getMeters()` | `AnalyserNode`s for mic and playback, or `null`, for drawing a waveform. |

`react` is an optional peer dependency. `createVoiceCall` from `@ashiknesin/voice-agent-sdk/browser` is the same controller without React: `subscribe`, `getState`, and the controls above.

## Statuses

```
idle ──start()──▶ connecting ──▶ listening ⇄ speaking
                                   │    ▲        ▲
                               working│    │ bot audio  (derived from playback level)
                                      ▼    │
                                 standby ───┘        (provider paused, or a wake reconnect)
                                   │
                             reconnecting ──▶ listening   (browser redials; server enforces the budget)
                                   │
                                 idle ◀── hang up / ended
```

`working` is set by the server while `onTask` runs. `standby` is shown for a wake reconnect too, so a user who starts talking sees "standby" rather than an error-like "reconnecting".

## What the page does

1. Opens the microphone only if a registered adapter needs audio. `media: "none"` adapters (the fake) skip it.
2. Prepares an SDP offer for every WebRTC adapter and sends them with the start request. Relay adapters need nothing up front.
3. The server chooses the adapter. The page connects that adapter's media: sets the SDP answer on its peer connection, or opens the relay WebSocket with the one-time ticket.
4. Subscribes to the event stream. On `redial`, it builds a fresh offer (WebRTC) and POSTs `/redial`, with backoff `1s, 2s, 4s, 8s, 15s`. It gives up on `401/403/404/409` or when the server ends the call.
5. If the event stream is lost for `streamLostMs` (30 s), the call ends with `error.code === "stream_lost"`.

If the server picks an adapter the page has no browser adapter for, the call is hung up and `error.code === "adapter_missing"`.

## Browser adapters

```ts
import { openaiLiveClient } from "@ashiknesin/voice-agent-sdk/openai/client";
import { deepgramClient } from "@ashiknesin/voice-agent-sdk/deepgram/client";
import { fakeClient } from "@ashiknesin/voice-agent-sdk/fake/client";
```

| Adapter | `media` | What `connect` does |
| --- | --- | --- |
| `openaiLiveClient({ createContext? })` | `webrtc` | Sets the SDP answer; plays the remote track through an `Audio` element; ducks playback when the user talks over it; reports a failed peer connection so the call reconnects. |
| `deepgramClient()` | `relay` | Opens the relay WebSocket. Captures the mic at 24 kHz PCM16, plays back what arrives, stops playback on `interrupted`. |
| `fakeClient()` | `none` | Nothing. For testing a UI without audio. |

Each implements:

```ts
interface BrowserAdapter<Name extends string> {
  name: Name;
  media: "webrtc" | "relay" | "none";
  prepare?(stream: MediaStream): Promise<unknown>;           // an SDP offer
  connect(connect: BrowserConnect, ctx: BrowserMediaContext, prepared: unknown): Promise<BrowserMedia>;
}
```

## Microphone errors

`error.code` when the mic cannot be opened: `permission_denied`, `no_device`, `busy` (another app holds it), `unsupported` (no `getUserMedia` or WebRTC). Each maps to a message a user can act on.

## Import paths and the server

The browser entries (`/browser`, `/react`, `*/client`) never import `ws` or `node:*`. The build checks this; so does the bundle guard in `npm run build`.
