# Security

## Who does what

The voice provider is an untrusted third party with two jobs: listen and speak. It receives the call's audio, the `session.instructions` you write, the `history` you pass, and the text of replies you ask it to say. It never holds your agent's tools, memory or credentials, and it cannot act: every request for work comes back to your server as `onTask`.

**A spoken "yes" is not permission.** The provider hears the user and reports words; it is not an authenticator. Approvals, tool permissions and payments stay in your agent behind its normal checks. The SDK offers no spoken-approval feature on purpose.

## Keys

- Provider API keys live only in your server process. The browser receives an SDP answer (OpenAI) or a one-time relay ticket (Deepgram), never a credential.
- Pass keys in `secrets` so they are stripped from every error message, warning and event the SDK produces. Key-shaped strings (`sk-…`, `Bearer …`, `token=…`) are scrubbed even when not listed.
- The `raw` field on provider events is redacted the same way.

## Requests

- `authorize` is required. Every route under the handler checks it first.
- Every request that names a `callId` is checked against the call's owner (`ownerKey(user)`). Another user's call id yields `403`, an unknown one `404`.
- One call per owner by default (`maxCallsPerOwner`). A second start is `409 already_on_call` unless the browser asks to replace the current call.

## Relay

- Relay tickets are 192-bit random values, single-use, bound to the call and owner, and expire after 30 seconds.
- The relay upgrade checks `Origin`: by default it must match the request's `Host`. Pass `allowedOrigins` to `attach` for a different setup.
- Frames are capped at 512 KB and buffered output at 2 MB; a slow browser cannot grow server memory without bound.
- Only binary PCM frames are forwarded to the provider; text frames are ignored.

## Limits that protect the bill

- Fallback to another provider happens only when the first provider definitely started no session (`started: false`), so a fallback never creates a second billed call.
- Reconnects are bounded by `reconnectWindowMs` and `maxReconnectAttempts` per drop; hang-up always wins over a reconnect in progress.
- Deepgram's standby closes the billed upstream socket; OpenAI's standby pauses natively.
- `idleMs` and `pageGoneMs` end calls nobody is using.

## Deployment

Server-controlled mode (the only mode in 0.1) holds a provider connection in your Node process and needs a long-running server. Serverless function hosts cannot do this; browser-controlled mode for hosted agents is planned for 0.2. Put the relay in the same region as users: the SDK adds no measurable delay on the direct WebRTC path and well under 50 ms on the relay within one region.

## Reporting

Email security concerns to the maintainer rather than opening a public issue. There is no telemetry in this package.
