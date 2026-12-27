# Adapters

An adapter translates between the provider and the SDK's contract. The call session never talks to a provider directly.

## OpenAI GPT-Live — `@ashiknesin/voice-agent-sdk/openai`

Audio goes straight from the browser to OpenAI over WebRTC. The server opens the session (`POST /v1/live/sessions`) and holds a sideband WebSocket to speak, add context, read transcripts and receive hand-offs.

```ts
openaiLive({
  apiKey,
  model?: "gpt-live-1.2",
  voice?: "marin",
  speechEagerness?: "low" | "medium" | "high",   // default "medium"
  idleTimeoutS?: 20,                               // seconds of quiet before the provider pauses
  fetch?, createSocket?,                           // for tests
  ackTimeoutMs?: 10_000,                           // say() resolves "unknown" after this without an ack
})
```

Per call, `session.native`:

```ts
{ voice?: string; speechEagerness?: "low" | "medium" | "high" }
```

| Capability | How |
| --- | --- |
| Standby | Native (`session.paused` / `session.resumed`). Server text does **not** wake a paused session; use `standby: { wakeToSpeak: true }` to reconnect and speak. |
| Silent context | `session.thinking.append` |
| Behaviour change | `session.instructions.append` |
| Speak | `session.commentary.append`; delivery is `accepted` on `session.commentary.appended`, `refused` on `context_injection_incomplete`, `unknown` if the line closes first |
| Hand-off | Client delegation (`session.delegation.created`); the user's words come from the transcript |

`media: "webrtc"` — the browser must send an SDP offer.

## Deepgram Voice Agent — `@ashiknesin/voice-agent-sdk/deepgram`

Deepgram has no browser credential, so audio passes through a relay on your server. The adapter owns the upstream WebSocket (`wss://agent.deepgram.com/v1/agent/converse`), waits for Deepgram's `Welcome` before sending `Settings`, and fails the open with Deepgram's own reason if an `Error` arrives first.

```ts
deepgram({
  apiKey,
  sleepAfterMs?: 60_000,     // quiet time before the line sleeps (Deepgram bills connected time)
  wakeLevel?: 0.06,          // mic RMS that wakes a sleeping line
  keepAliveMs?: 8_000,
  createSocket?, now?,       // for tests
})
```

Per call, `session.native`:

```ts
{
  voice?: string;              // TTS model, default "flux-kit-en"; "aura-2-*" also works
  speechEagerness?: "low" | "medium" | "high";
  think?: { provider: { type: "open_ai" | "anthropic" | "google" | "deepgram"; model: string; reasoning_mode?: "low" | "medium" | "high" } }; // default open_ai/gpt-6-luna
  greeting?: string;           // Deepgram has no silent channel, so the opening line is fixed text
}
```

| Capability | How |
| --- | --- |
| Standby | Reopen. After `sleepAfterMs` quiet the adapter emits `standby`, closes the billed socket without a `closed` event, keeps the browser relay up, holds two seconds of preroll, and reopens on three loud mic frames or when the server speaks. `keepAwake(true)` holds it while a task runs. |
| Silent context | Approximated: `UpdatePrompt` with a "background update, replaces the last one" prefix |
| Speak | `InjectAgentMessage`; `accepted` on send, `InjectionRefused` moves the reply to `undelivered()` |
| Hand-off | Client function `delegate_to_bot` with the user's words, answered at once |

`DEEPGRAM_THINK_PRESETS` lists the thinking models Deepgram currently offers; a retired model (`gpt-5-mini`, `claude-3-5-haiku-latest`, `gemini-2.5-flash`) is swapped for its replacement automatically. Transcript segments arrive with `complete: true`, so consecutive sentences are spaced in the transcript.

`media: "relay"` — call `calls.attach(server)`.

## Fake — `@ashiknesin/voice-agent-sdk/fake`

A scripted, in-memory provider. No network, no key, no bill. It implements the full contract and passes the same shared test suite as the real adapters.

```ts
const fake = fakeAdapter({
  name?: "fake",
  media?: "none" | "relay",        // "relay" exercises the server audio path
  capabilities?: Partial<VoiceCapabilities>,
  holdAcks?: boolean,              // say() stays pending until releaseAcks() or the line closes
  rejectKey?: boolean,             // open() fails with bad_key
  script?: FakeStep[],             // played each time a line opens
});

// Steps
{ say: "Hi!" }  { hear: "Book a flight" }  { task: true, request?: "…" }
{ drop: true, reason?: "…" }  { interrupt: true }  { standby: true }  { awake: true }
{ refuse: true }  { close: true }  { wait: ms }          // every step also accepts delayMs

// Or drive it by hand
fake.controller.hear("…");  fake.controller.say("…");  fake.controller.task("…");
fake.controller.drop("network");  fake.controller.standby();  fake.controller.awake();
fake.controller.refuseNextSay();  fake.controller.holdAcks();  fake.controller.releaseAcks();
fake.controller.lines;              // every line's input, said, contexts, audio counts, events
```

`fakeClient()` (`…/fake/client`) is the browser half: `media: "none"`, so no microphone is opened.

## The contract

```ts
interface VoiceAdapter<Name extends string, Native = unknown> {
  readonly name: Name;
  readonly mode: "server" | "browser";          // "browser" arrives with hosted agents in 0.2
  readonly media: "webrtc" | "relay" | "none";
  readonly capabilities: { standby: "native" | "reopen" | "none"; silentContext: boolean; serverSpeech: boolean; taskRequest: boolean };
  validate?(session: VoiceSession<Native>): void;   // throw VoiceValidationError before any network call
  open(input: OpenCallInput<Native>): Promise<CallLine>;
}

interface CallLine {
  readonly id: string;
  readonly connect: { kind: "webrtc"; answer: string } | { kind: "relay" } | { kind: "none" };
  readonly media?: MediaRelay;                 // only for relay adapters: sendAudio / onAudio / onSignal
  onEvent(listener: (event: VoiceEvent) => void): () => void;
  say(text: string, taskId?: string): Promise<"accepted" | "refused" | "unknown">;
  context?(text: string, taskId?: string): void;
  instruct?(text: string): void;
  keepAwake?(held: boolean): void;
  undelivered(): readonly PendingSpeech[];
  close(): Promise<void>;                      // silent: the caller knows
}
```

Events a line emits: `started`, `heard`, `said`, `interrupted`, `task`, `usage`, `standby`, `awake`, `error` (non-fatal), `closed` (the provider went away). Every event may carry `id` (for dedup after a reconnect) and `raw` (the provider's payload, with secrets removed).

`open(input)` receives the `session`, the full `history` (including this call's transcript on a reconnect), the browser's SDP `offer` when `media === "webrtc"`, `openingSpeech` to say first after a reconnect, `reconnecting`, and `standby`.

### Testing an adapter

Write a harness that can open the adapter and drive provider events, then call the shared suite:

```ts
import { adapterSuite } from "../../tests/adapters/suite.ts";
adapterSuite("myprovider", () => buildHarness());
```

It checks the declared contract, `validate`, the connect kind, transcript and hand-off mapping, `say` delivery in all three outcomes, close semantics, key redaction, the rejected-key path, and the relay path for relay adapters.
