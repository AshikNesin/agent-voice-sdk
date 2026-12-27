# Changelog

## 0.1.1

Ports the latest voice-call fixes from tiny-agents.

- Deepgram: new Voice Agent endpoint (`agent.deepgram.com`), `Welcome` handshake before `Settings`, `Error` before ready fails the open with the provider's reason, empty history no longer sends an empty `context`, current thinking models with automatic swaps for retired ones (`DEEPGRAM_THINK_PRESETS`).
- Transcript segments carry `complete`; consecutive completed sentences are spaced when merged.
- Line errors with the codes `context_injection_incomplete` and `FUNCTION_CALL_CANCELLED` are expected bookkeeping and no longer reach the browser as warnings.

## 0.1.0

First release. Server-controlled calls for OpenAI GPT-Live and Deepgram Voice Agent.

- `createVoiceClient` with a default adapter and fallback that only runs when the first provider started no call.
- `createVoiceHandler`: `authorize`, per-call `session`, `onTask`, `onUndelivered`, a `Request → Response` route handler, an SSE event stream, one-time relay tickets, owner checks on every request and a server-side call registry.
- Call session: hand-offs reach `onTask` exactly once with the user's words and an abort signal; reconnects carry history and replay only undelivered replies; standby, idle and page-gone limits; hang-up wins over a reconnect.
- Adapters: `openaiLive` (WebRTC + sideband, delivery by acknowledgement), `deepgram` (server relay, closes the billed line on standby and wakes on speech), `fakeAdapter` (scripted, for tests).
- Browser: `createVoiceCall` controller, `useVoiceAgent` hook, WebRTC and relay media paths, playback ducking, microphone error codes.
- Shared adapter test suite; 91 tests; no runtime dependencies except `ws`.
