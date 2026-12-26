import type { CallEvent, CallStatus, TranscriptLine } from "../types.ts";
import { VoiceError, errorText } from "../errors.ts";
import type { StartBody, StartResult, RedialBody, RedialResult, VoiceHttpError } from "../wire.ts";
import { applyMute, closePeer, micError, openMic } from "./media.ts";
import {
  DEFAULT_REDIAL_BACKOFF_MS,
  SPEAKING_LEVEL,
  type BrowserAdapter,
  type BrowserCallStatus,
  type BrowserMedia,
  type BrowserMediaContext,
  type Unsubscribe,
  type VoiceCall,
  type VoiceCallError,
  type VoiceCallOptions,
  type VoiceCallState,
} from "./types.ts";

const IDLE: VoiceCallState = {
  status: "idle",
  callId: null,
  adapter: null,
  muted: false,
  transcript: [],
  error: null,
  warning: null,
  startedAt: null,
};
const MAX_TRANSCRIPT = 100;

class HttpFailure extends VoiceError {
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(code, message);
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function toError(error: unknown): VoiceCallError {
  if (error instanceof VoiceError) return { code: error.code, message: error.message };
  return { code: "unknown", message: errorText(error) || "Something went wrong." };
}

/**
 * Framework-agnostic call controller. The React hook is a thin wrapper over this,
 * and everything here can run in a test with a few globals stubbed.
 */
export function createVoiceCall(options: VoiceCallOptions): VoiceCall {
  const fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const adapters = new Map<string, BrowserAdapter>();
  for (const adapter of options.adapters) {
    if (adapters.has(adapter.name)) throw new Error(`Two browser adapters are named "${adapter.name}".`);
    adapters.set(adapter.name, adapter);
  }
  if (adapters.size === 0) throw new Error("useVoiceAgent needs at least one browser adapter.");
  const origin = typeof location !== "undefined" ? location.origin : "";
  const endpoint = (/^https?:\/\//.test(options.endpoint) ? options.endpoint : `${origin}${options.endpoint.startsWith("/") ? "" : "/"}${options.endpoint}`).replace(/\/+$/, "");
  const backoff = options.redialBackoffMs ?? DEFAULT_REDIAL_BACKOFF_MS;
  const streamLostMs = options.streamLostMs ?? 30_000;

  const listeners = new Set<() => void>();
  let state: VoiceCallState = IDLE;
  const set = (patch: Partial<VoiceCallState>) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  const levels = { mic: 0, bot: 0 };
  let meters: { mic: AnalyserNode | null; bot: AnalyserNode | null } = { mic: null, bot: null };
  let attempt = 0;
  let stream: MediaStream | null = null;
  let media: BrowserMedia | null = null;
  let adapter: BrowserAdapter | null = null;
  const prepared = new Map<string, unknown>();
  let callId: string | null = null;
  let serverStatus: CallStatus | null = null;
  let working = false;
  let speaking = false;
  let redialing = false;
  let starting = false;
  let wakeRedial = false;
  let redialTimer: ReturnType<typeof setTimeout> | null = null;
  let streamLostTimer: ReturnType<typeof setTimeout> | null = null;
  let events: AbortController | null = null;

  const derive = (): BrowserCallStatus => {
    if (!callId) return starting ? "connecting" : "idle";
    if (serverStatus === "reconnecting") return wakeRedial ? "standby" : "reconnecting";
    if (redialing) return "reconnecting";
    if (serverStatus === "standby") return "standby";
    if (working) return "working";
    if (speaking) return "speaking";
    return "listening";
  };
  const refresh = () => set({ status: derive() });

  const clearTimers = () => {
    if (redialTimer) clearTimeout(redialTimer);
    redialTimer = null;
    if (streamLostTimer) clearTimeout(streamLostTimer);
    streamLostTimer = null;
  };

  /** Drop every browser resource. Any work in flight sees its attempt expire. */
  const teardown = () => {
    attempt += 1;
    starting = false;
    redialing = false;
    clearTimers();
    events?.abort();
    events = null;
    media?.close();
    media = null;
    for (const value of prepared.values()) closePeerOf(value);
    prepared.clear();
    if (stream) for (const track of stream.getTracks()) track.stop();
    stream = null;
    levels.mic = 0;
    levels.bot = 0;
    meters = { mic: null, bot: null };
    serverStatus = null;
    working = false;
    speaking = false;
    wakeRedial = false;
  };

  const idle = (error: VoiceCallError | null, warning: string | null = null) => {
    teardown();
    callId = null;
    adapter = null;
    set({ ...IDLE, error, warning });
  };

  const post = async (path: string, body: unknown): Promise<Response> => {
    return fetch(`${endpoint}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  };

  const httpFailure = async (response: Response, fallback: string): Promise<HttpFailure> => {
    let code = `http_${response.status}`;
    let message = fallback;
    try {
      const json = (await response.json()) as VoiceHttpError;
      if (json?.error?.message) message = json.error.message;
      if (json?.error?.code) code = json.error.code;
    } catch {}
    return new HttpFailure(response.status, code, message);
  };

  const endOnServer = (id: string) => {
    void post("/hang-up", { callId: id }).catch(() => {});
  };

  const makeContext = (): BrowserMediaContext => ({
    get stream() {
      return stream!;
    },
    isMuted: () => state.muted,
    onLevels: (l) => {
      levels.mic = l.mic;
      levels.bot = l.bot;
      const nowSpeaking = l.bot >= SPEAKING_LEVEL;
      if (nowSpeaking !== speaking) {
        speaking = nowSpeaking;
        refresh();
      }
    },
    onMeters: (m) => {
      meters = m;
    },
    onInterrupted: () => {
      levels.bot = 0;
      if (speaking) {
        speaking = false;
        refresh();
      }
    },
    onClosed: () => {
      if (callId && !redialing && !starting) void runRedial();
    },
    ...(options.createSocket ? { createSocket: options.createSocket } : {}),
    ...(options.createContext ? { createContext: options.createContext } : {}),
  });

  const connectMedia = async (connect: StartResult["connect"], preparedNow: unknown) => {
    if (!adapter) throw new Error("No adapter.");
    if (adapter.media !== "none" && !stream) throw new Error("The microphone is gone. Reload to call again.");
    media = await adapter.connect(connect, makeContext(), preparedNow);
    if (stream) applyMute(stream, state.muted);
  };

  const closePeerOf = (value: unknown) => {
    if (value && typeof value === "object" && "pc" in value) closePeer((value as { pc: RTCPeerConnection }).pc);
  };

  const prepareOffers = async (): Promise<Record<string, string>> => {
    const offers: Record<string, string> = {};
    for (const [name, candidate] of adapters) {
      if (candidate.media !== "webrtc" || !candidate.prepare) continue;
      const made = await candidate.prepare(stream!);
      prepared.set(name, made);
      offers[name] = (made as { offerSdp: string }).offerSdp;
    }
    return offers;
  };

  const runRedial = async (reason?: "wake"): Promise<void> => {
    if (redialing || !callId || !adapter) return;
    redialing = true;
    wakeRedial = reason === "wake";
    refresh();
    const myAttempt = attempt;
    const myCall = callId;
    const cancelled = () => attempt !== myAttempt || callId !== myCall;
    let failures = 0;
    try {
      for (;;) {
        if (failures > 0) {
          await sleep(backoff[Math.min(failures - 1, backoff.length - 1)] ?? 1_000);
          if (cancelled()) return;
        }
        let preparedNow = prepared.get(adapter.name);
        try {
          if (adapter.media === "webrtc") {
            if (!stream) throw new HttpFailure(0, "no_microphone", "The microphone is gone. Reload to call again.");
            preparedNow = await adapter.prepare!(stream);
            prepared.set(adapter.name, preparedNow);
          }
          const offer = (preparedNow as { offerSdp?: string } | undefined)?.offerSdp;
          const response = await post("/redial", { callId: myCall, ...(offer ? { offer } : {}), ...(reason ? { reason } : {}) } satisfies RedialBody);
          if (!response.ok) throw await httpFailure(response, "Could not reconnect the voice call.");
          const result = (await response.json()) as RedialResult;
          if (result.adapter !== adapter.name) throw new HttpFailure(0, "adapter_changed", "The voice provider changed. Reload the page to call again.");
          media?.close();
          media = null;
          await connectMedia(result.connect, preparedNow);
          if (cancelled()) return teardown();
          serverStatus = "live";
          wakeRedial = false;
          redialing = false;
          refresh();
          return;
        } catch (error) {
          if (cancelled()) {
            closePeerOf(preparedNow);
            return;
          }
          const status = error instanceof HttpFailure ? error.status : 0;
          if (status === 401 || status === 403 || status === 404 || status === 409 || (error as HttpFailure).code === "adapter_changed") throw error;
          failures += 1;
          if (failures > backoff.length) throw error;
        }
      }
    } catch (error) {
      if (cancelled()) return;
      const id = callId;
      idle(toError(error));
      if (id) endOnServer(id);
    } finally {
      redialing = false;
    }
  };

  const mergeCaption = (line: TranscriptLine) => {
    const index = state.transcript.findIndex((t) => t.id === line.id);
    const transcript = index >= 0 ? state.transcript.map((t) => (t.id === line.id ? line : t)) : [...state.transcript, line].slice(-MAX_TRANSCRIPT);
    set({ transcript });
  };

  const handleEvent = (event: CallEvent) => {
    switch (event.type) {
      case "snapshot":
        if (event.call.callId !== callId) return;
        set({ transcript: event.call.transcript.slice(-MAX_TRANSCRIPT), warning: event.call.warning });
        if (event.call.status === "ended") return idle(null, event.call.warning);
        serverStatus = event.call.status === "connecting" ? "live" : event.call.status;
        working = event.call.working;
        refresh();
        if (serverStatus === "reconnecting" && !redialing) void runRedial();
        return;
      case "state":
        if (event.callId !== callId) return;
        if (event.status === "ended") return;
        serverStatus = event.status;
        working = event.working;
        refresh();
        return;
      case "redial":
        if (event.callId !== callId) return;
        wakeRedial = event.reason === "wake";
        serverStatus = "reconnecting";
        refresh();
        void runRedial(event.reason === "wake" ? "wake" : undefined);
        return;
      case "caption":
        if (event.callId === callId) mergeCaption(event.line);
        return;
      case "warning":
        if (event.callId === callId) set({ warning: event.message });
        return;
      case "error":
        if (event.callId === callId) set({ warning: event.message });
        return;
      case "usage":
        return;
      case "ended":
        if (event.callId !== callId) return;
        idle(null, event.message);
        return;
    }
  };

  const readSse = async (body: ReadableStream<Uint8Array>, signal: AbortSignal) => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = chunk
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (!data) continue;
          try {
            handleEvent(JSON.parse(data) as CallEvent);
          } catch {}
          if (signal.aborted) return;
        }
      }
    } finally {
      reader.releaseLock();
    }
  };

  const runEvents = async (signal: AbortSignal, myCall: string) => {
    let retries = 0;
    while (!signal.aborted && callId === myCall) {
      try {
        const response = await fetch(`${endpoint}?callId=${encodeURIComponent(myCall)}`, { signal, headers: { accept: "text/event-stream" } });
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          if (callId === myCall) idle(null);
          return;
        }
        if (!response.ok || !response.body) throw new Error(`event stream HTTP ${response.status}`);
        if (streamLostTimer) clearTimeout(streamLostTimer);
        streamLostTimer = null;
        await readSse(response.body, signal);
        if (signal.aborted || callId !== myCall) return;
      } catch (error) {
        if (signal.aborted || callId !== myCall) return;
      }
      // The stream dropped. Give it streamLostMs to come back, then end the call.
      if (!streamLostTimer) {
        streamLostTimer = setTimeout(() => {
          streamLostTimer = null;
          if (callId === myCall && !signal.aborted) {
            const id = callId;
            idle({ code: "stream_lost", message: "Lost connection to the server." });
            if (id) endOnServer(id);
          }
        }, streamLostMs);
      }
      await sleep(Math.min(500 * 2 ** retries++, 5_000));
    }
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async start(startOptions = {}) {
      if (starting) return;
      if (callId) {
        if (!startOptions.replaceCurrent) {
          set({ error: { code: "already_on_call", message: "Already on a call. End it first." } });
          return;
        }
        await this.end();
      }
      const requested = startOptions.adapter ?? null;
      if (requested && !adapters.has(requested)) {
        set({ error: { code: "validation", message: `No browser adapter named "${requested}".` } });
        return;
      }
      starting = true;
      attempt += 1;
      const myAttempt = attempt;
      const cancelled = () => attempt !== myAttempt;
      set({ ...IDLE, status: "connecting" });

      const needsMic = [...adapters.values()].some((a) => a.media !== "none");
      try {
        stream = needsMic ? await openMic() : null;
      } catch (error) {
        starting = false;
        idle(toError(error instanceof VoiceError ? error : micError(error)));
        return;
      }
      if (cancelled()) {
        if (stream) for (const track of stream.getTracks()) track.stop();
        stream = null;
        starting = false;
        return;
      }

      let body: StartBody;
      try {
        const offers = await prepareOffers();
        body = {
          ...(Object.keys(offers).length > 0 ? { offers } : {}),
          ...(requested ? { adapter: requested } : {}),
          ...(startOptions.replaceCurrent ? { replaceCurrent: true } : {}),
        };
      } catch (error) {
        starting = false;
        idle(toError(error));
        return;
      }
      if (cancelled()) return teardown();

      let started: StartResult;
      let startedId: string | null = null;
      try {
        const response = await post("", body);
        if (!response.ok) throw await httpFailure(response, "Could not start the voice call.");
        started = (await response.json()) as StartResult;
        startedId = started.callId;
        if (cancelled()) throw new HttpFailure(0, "cancelled", "Cancelled.");
        adapter = adapters.get(started.adapter) ?? null;
        if (!adapter) throw new HttpFailure(0, "adapter_missing", `The server chose "${started.adapter}", which this page has no browser adapter for.`);
        for (const [name, value] of prepared) {
          if (name !== adapter.name) {
            closePeerOf(value);
            prepared.delete(name);
          }
        }
        await connectMedia(started.connect, prepared.get(adapter.name));
      } catch (error) {
        starting = false;
        if (startedId) endOnServer(startedId);
        if (cancelled()) return teardown();
        idle(toError(error));
        return;
      }

      callId = started.callId;
      starting = false;
      serverStatus = "live";
      working = false;
      wakeRedial = false;
      set({ callId, adapter: started.adapter, startedAt: started.startedAt, muted: false, transcript: [], error: null, warning: null, status: "listening" });
      const controller = new AbortController();
      events = controller;
      void runEvents(controller.signal, started.callId);
    },

    async end() {
      const id = callId;
      idle(null);
      if (id) endOnServer(id);
    },

    setMute(muted) {
      if (stream) applyMute(stream, muted);
      if (state.muted !== muted) set({ muted });
    },

    toggleMute() {
      this.setMute(!state.muted);
    },

    getLevels: () => ({ ...levels }),
    getMeters: () => ({ ...meters }),
  };
}

export type { VoiceCall as BrowserVoiceCall };
