# Server API

Everything here is imported from `@ashiknesin/voice-agent-sdk/server` (which re-exports the root entry).

## `createVoiceClient(options)`

Holds the adapters and the fallback order.

```ts
const voice = createVoiceClient({
  adapters: [openaiLive({ apiKey }), deepgram({ apiKey })],
  defaultAdapter: "openai",           // default: the first adapter
  fallback: { adapters: ["deepgram"] },
});
```

`voice.open(requested, input)` validates the session with the adapter's `validate`, then opens a line. It moves to the next fallback adapter **only** when the previous one threw a `VoiceAdapterError` with `started: false` — a rejected key, no credit, a rate limit, a connection that never opened. If a provider created a session and the attach failed afterwards (`started: true`), the error surfaces and no second call is placed.

## `createVoiceHandler(voice, options)`

```ts
export interface VoiceHandlerOptions<User> {
  authorize: (request: Request) => User | Promise<User>;
  ownerKey?: (user: User) => string;                 // default user.id, else String(user)
  session: (ctx: { user: User; request: Request; adapter: string }) => VoiceSession | Promise<VoiceSession>;
  onTask: (input: TaskInput<User>) => string | void | Promise<string | void>;
  onUndelivered?: (input: UndeliveredInput & { user: User }) => void | Promise<void>;
  onTaskError?: (input: TaskInput<User>, error: unknown) => string | void | Promise<string | void>;
  onEvent?: (event: CallEvent, user: User) => void;
  secrets?: readonly string[];
  endpoint?: string;                                 // "/api/voice"
  timings?: Partial<SessionTimings>;
  standby?: "off" | "on" | { wakeToSpeak: boolean }; // "on"
  cancelTasksOnHangUp?: boolean;                     // false
  maxCallsPerOwner?: number;                         // 1
}
```

Returns `{ endpoint, fetch, attach, calls }`.

- **`fetch(request)`** is a standard `Request → Response` handler. Mount it at `endpoint` and every path below it. JSON errors look like `{ error: { code, message, adapter? } }`.
- **`attach(httpServer, { path?, allowedOrigins? })`** adds the WebSocket upgrade for relay adapters. Call it once; it returns `{ close }`.
- **`calls`** is a registry: `get(callId)`, `active()`, `end(callId, reason?)`, `stop(reason?)` for shutdown.

### Routes

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/voice` | `{ adapters, defaultAdapter, media }` |
| `POST` | `/api/voice` | Start. Body `{ adapter?, offer?, offers?, replaceCurrent? }` → `201 { callId, adapter, status, connect, startedAt }` |
| `POST` | `/api/voice/redial` | Reconnect a line. Body `{ callId, offer?, reason?: "wake" }` → `{ callId, adapter, connect }` |
| `POST` | `/api/voice/hang-up` | Body `{ callId? }` → `{ ended, callId }`. Without an id, ends the caller's call. |
| `GET` | `/api/voice?callId=` | Server-sent events for that call. Starts with a `snapshot`. |
| `WS` | `/api/voice/ws?ticket=` | Audio relay. Binary frames are 24 kHz mono PCM16 both ways; `{"type":"interrupted"}` stops playback. |

### `session`

Called once per call, before the line opens. Return the provider-facing setup:

```ts
{ instructions: string; history: { role: "user" | "assistant"; text: string }[]; native?: AdapterSpecific }
```

`history` is what the provider is told about the conversation so far. `native` is read only by the chosen adapter and validated before any network call (see [Adapters](./adapters.md)). On a reconnect the session is not called again: the SDK reopens the line with the original history plus everything said in the call.

### `onTask`

Each hand-off reaches it exactly once, including across a reconnect.

```ts
onTask: async ({ taskId, request, call, user, signal }) => {
  call.context("Still working…");  // facts the provider knows but does not say (where supported)
  call.say("Taking a look.");      // words the provider says now
  const result = await agent.run(request, { signal });
  return result.text;              // spoken; return nothing to stay silent
}
```

- `request` is the user's words: from the provider when it passes them (Deepgram), else from the transcript since the last hand-off (OpenAI).
- Two hand-offs that arrive inside `handoffWaitMs` are merged into one call with the later `taskId`.
- The returned text is spoken with `taskId`. If the call has ended by then, or the provider refuses the reply, it goes to `onUndelivered` instead.
- If `onTask` throws, `onTaskError` may return text to say; nothing is said by default.
- `signal` is aborted on hang-up only when `cancelTasksOnHangUp` is true. The default leaves running work alone.

`call` is a `CallHandle`: `id`, `adapter`, `user`, `status()`, `say(text, taskId?)`, `context(text, taskId?)`, `instruct(text)`, `transcript()`, `end(reason?)`.

### Timings

| Option | Default | Meaning |
| --- | --- | --- |
| `handoffWaitMs` | `700` | Quiet time after the user stops talking before a hand-off is dispatched. |
| `idleMs` | `300000` | Silence that ends a call. Paused while a task runs. |
| `reconnectWindowMs` | `60000` | Total time a reconnect may take, per drop. |
| `maxReconnectAttempts` | `5` | Attempts per drop. |
| `pageGoneMs` | `30000` | How long the browser may stop listening before the call ends. `0` disables. |

### Standby

- `"on"` (default): the adapter uses its own standby. OpenAI pauses itself; text cannot wake it, so replies queue until the user speaks. Deepgram closes the billed line after a quiet minute and reopens it on speech or when the server speaks.
- `{ wakeToSpeak: true }`: when a reply arrives for a paused line, reconnect the line and speak it first. Costs a reconnect (about 4 s on OpenAI).
- `"off"`: keep the line awake and billed.

### Errors

| Class | Codes | HTTP |
| --- | --- | --- |
| `VoiceValidationError` | `validation` | 400 |
| `VoiceAdapterError` | `bad_key` 409 · `no_credit` 402 · `rate_limited` 429 · `session_limit` 429 · `connection_failed` 502 · `refused` 502 · `provider_error` 502 | as listed |
| `VoiceError` (other) | e.g. `already_on_call`, `conflict` | 409 |

`VoiceAdapterError` carries `adapter`, the shared `code`, the provider's original error as `cause`, and `started`. Every message is scrubbed of `secrets` and of key-shaped strings before it leaves the SDK.

## Events

`onEvent` receives what the browser receives:

```ts
type CallEvent =
  | { type: "snapshot"; call: CallSnapshot }
  | { type: "state"; callId; status: "connecting" | "live" | "standby" | "reconnecting"; working: boolean }
  | { type: "redial"; callId; reason: "dropped" | "limit" | "wake"; attempt }
  | { type: "caption"; callId; line: { id; speaker: "user" | "assistant"; text; at } }
  | { type: "usage"; callId; seconds }
  | { type: "warning"; callId; message }
  | { type: "error"; callId; message; code? }        // non-fatal: the call goes on
  | { type: "ended"; callId; reason; message; seconds }
```

`usage` reports connected seconds. Prices are left to the app.

## Node http example

```ts
import { createServer } from "node:http";

const server = createServer(async (req, res) => {
  const response = await calls.fetch(await toRequest(req)); // build a Request from req
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) await response.body.pipeTo(toWritable(res));
  else res.end();
});
calls.attach(server);
server.listen(3000);
```

See [examples/node/server.ts](../examples/node/server.ts) for a complete, runnable version.
