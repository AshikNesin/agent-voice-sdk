import { randomUUID } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import { VoiceAdapterError, VoiceValidationError, redact, scrubError, scrubRaw } from "../errors.ts";
import { createEmitter } from "../emitter.ts";
import type { CallLine, Delivery, MediaRelay, OpenCallInput, PendingSpeech, VoiceAdapter, VoiceCapabilities, VoiceEvent } from "../types.ts";

/**
 * Deepgram Voice Agent. Deepgram has no browser credential, so the browser's microphone
 * audio passes through the server relay on its way to Deepgram's WebSocket, and Deepgram's
 * audio passes back the same way. Deepgram bills connected time and cannot pause, so standby
 * closes the upstream socket and wakes it on speech or when the server wants to speak.
 */
export interface DeepgramThink {
  readonly provider: {
    readonly type: "open_ai" | "anthropic" | "google" | "deepgram";
    readonly model: string;
    readonly reasoning_mode?: "low" | "medium" | "high";
  };
}

export interface DeepgramNative {
  /** A Deepgram TTS model, default `flux-kit-en`. `aura-2-*` voices also work. */
  readonly voice?: string;
  readonly speechEagerness?: "low" | "medium" | "high";
  /** The model that thinks of replies, through Deepgram. */
  readonly think?: DeepgramThink;
  /** Deepgram has no silent channel, so the opening line is a fixed greeting. */
  readonly greeting?: string;
}

export interface MediaSocket {
  readonly readyState: number;
  send(data: string | Buffer, options?: { binary?: boolean }): void;
  close(code?: number, reason?: string): void;
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: RawData, isBinary: boolean) => void): unknown;
  on(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "unexpected-response", listener: (status: number) => void): unknown;
}

export interface DeepgramOptions {
  readonly apiKey: string;
  readonly createSocket?: (url: string, headers: Record<string, string>) => MediaSocket;
  readonly keepAliveMs?: number;
  readonly connectTimeoutMs?: number;
  /** Quiet time before the line sleeps. Default 60 s. */
  readonly sleepAfterMs?: number;
  /** Root-mean-square level, 0–1, that counts as the user speaking into a sleeping line. Default 0.06. */
  readonly wakeLevel?: number;
  readonly now?: () => number;
}

export const DEEPGRAM_CONVERSE_URL = "wss://agent.deepgram.com/v1/agent/converse";
export const DEEPGRAM_DELEGATE_FUNCTION = "delegate_to_bot";
export const DEEPGRAM_SAMPLE_RATE = 24_000;
/** Models Deepgram currently offers for the thinking step. Retired ones are swapped on use. */
export const DEEPGRAM_THINK_PRESETS: readonly DeepgramThink[] = [
  { provider: { type: "open_ai", model: "gpt-6-luna", reasoning_mode: "low" } },
  { provider: { type: "open_ai", model: "gpt-5.4-mini", reasoning_mode: "low" } },
  { provider: { type: "open_ai", model: "gpt-4.1-mini" } },
  { provider: { type: "anthropic", model: "claude-haiku-4-5" } },
  { provider: { type: "google", model: "gemini-2.5-flash-lite" } },
  { provider: { type: "deepgram", model: "think-fast" } },
];
export const DEFAULT_DEEPGRAM_THINK: DeepgramThink = DEEPGRAM_THINK_PRESETS[0]!;

const RETIRED_THINK_MODELS: Readonly<Record<string, string>> = {
  "open_ai/gpt-5-mini": "open_ai/gpt-6-luna",
  "anthropic/claude-3-5-haiku-latest": "anthropic/claude-haiku-4-5",
  "google/gemini-2.5-flash": "google/gemini-2.5-flash-lite",
};

function currentThink(native: DeepgramNative | undefined): DeepgramThink {
  const chosen = native?.think ?? DEFAULT_DEEPGRAM_THINK;
  const mapped = RETIRED_THINK_MODELS[`${chosen.provider.type}/${chosen.provider.model}`];
  if (!mapped) return chosen;
  const [type, model] = mapped.split("/");
  return { provider: { type: type as DeepgramThink["provider"]["type"], model: model! } };
}

const DELEGATE_RESPONSE =
  "Delegated. The owner's assistant agent is on it and its result will arrive as a system message. Acknowledge in a few words, then wait.";
const EAGERNESS = {
  low: { eot: 0.85, eager: 0.7, timeoutMs: 5_000 },
  medium: { eot: 0.7, eager: 0.5, timeoutMs: 5_000 },
  high: { eot: 0.55, eager: 0.35, timeoutMs: 2_500 },
} as const;
const MAX_PROMPT_CHARS = 25_000;
const PREROLL_FRAMES = 40;

export const DEEPGRAM_CAPABILITIES: VoiceCapabilities = {
  standby: "reopen",
  silentContext: false,
  serverSpeech: true,
  taskRequest: true,
};

type Spoken = { role: "user" | "assistant"; text: string };

function buildSettings(input: OpenCallInput<DeepgramNative>, spoken: readonly Spoken[]) {
  const native = input.session.native ?? {};
  const prompt = [input.session.instructions.trim(), ...(input.openingSpeech.length ? [] : [redialLine(input)])]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
  const eagerness = EAGERNESS[native.speechEagerness ?? "medium"];
  const voice = native.voice ?? "flux-kit-en";
  const think = currentThink(native);
  const history = [...input.history, ...spoken].map((line) => ({ type: "History", role: line.role, content: line.text }));
  return {
    type: "Settings",
    audio: {
      input: { encoding: "linear16", sample_rate: DEEPGRAM_SAMPLE_RATE },
      output: { encoding: "linear16", sample_rate: DEEPGRAM_SAMPLE_RATE, container: "none" },
    },
    agent: {
      // Deepgram rejects an empty context; send it only when there is history.
      ...(history.length > 0 ? { context: { messages: history } } : {}),
      ...(native.greeting?.trim() ? { greeting: native.greeting.trim() } : {}),
      listen: {
        provider: {
          type: "deepgram",
          version: "v2",
          model: "flux-general-en",
          eot_threshold: eagerness.eot,
          eager_eot_threshold: eagerness.eager,
          eot_timeout_ms: eagerness.timeoutMs,
        },
      },
      think: {
        provider: think.provider,
        prompt: redact(prompt).slice(0, MAX_PROMPT_CHARS),
        functions: [
          {
            name: DEEPGRAM_DELEGATE_FUNCTION,
            description:
              "Hand the user's request to their assistant agent, which can look things up, run tools and change files. Call it whenever the user asks you to do real work. Not for small talk or things you can answer yourself.",
            parameters: {
              type: "object",
              properties: { request: { type: "string", description: "The user's request in their own words" } },
              required: ["request"],
            },
            defer_until_eot: true,
          },
        ],
      },
      speak:
        voice.startsWith("aura-")
          ? { provider: { type: "deepgram", version: "v1", model: voice } }
          : { provider: { type: "deepgram", version: "v2", model: voice } },
    },
  };
}

function redialLine(input: OpenCallInput): string | undefined {
  if (!input.reconnecting) return undefined;
  const lines = input.openingSpeech.map((p) => p.text.trim()).filter(Boolean);
  if (lines.length === 0) return undefined;
  return `The voice line just reconnected. Do not greet again. Start speaking right away and tell the user, in your own natural words:\n${lines.join("\n")}`;
}

function handshakeError(status: number, body?: string): VoiceAdapterError {
  const fail = (code: VoiceAdapterError["code"], message: string) =>
    new VoiceAdapterError({ adapter: "deepgram", code, message, cause: body });
  if (status === 401 || status === 403) return fail("bad_key", "Deepgram rejected the API key.");
  if (status === 402) return fail("no_credit", "The Deepgram account is out of credit.");
  if (status === 429) return fail("rate_limited", "Deepgram rate limited the voice call.");
  return fail("connection_failed", `Deepgram refused the voice line (HTTP ${status}).`);
}

function pcmLevel(chunk: Uint8Array): number {
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  const samples = chunk.byteLength >> 1;
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const s = view.getInt16(i * 2, true) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / samples);
}

export function deepgram(options: DeepgramOptions): VoiceAdapter<"deepgram", DeepgramNative> {
  if (!options.apiKey) throw new VoiceValidationError("deepgram needs an apiKey.", "apiKey");
  const openSocket: (url: string, headers: Record<string, string>) => MediaSocket = options.createSocket ?? ((url, headers) => new WebSocket(url, { headers }));
  const keepAliveMs = options.keepAliveMs ?? 8_000;
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const sleepAfterMs = options.sleepAfterMs ?? 60_000;
  const wakeLevel = options.wakeLevel ?? 0.06;
  const now = options.now ?? (() => Date.now());
  const apiKey = options.apiKey;

  return {
    name: "deepgram",
    mode: "server",
    media: "relay",
    capabilities: DEEPGRAM_CAPABILITIES,

    validate(session) {
      const native = session.native as DeepgramNative | undefined;
      if (!native) return;
      if (native.speechEagerness !== undefined && !(native.speechEagerness in EAGERNESS)) {
        throw new VoiceValidationError("deepgram: speechEagerness must be low, medium or high.", "native.speechEagerness");
      }
      if (native.voice !== undefined && typeof native.voice !== "string") throw new VoiceValidationError("deepgram: voice must be a string.", "native.voice");
      if (native.greeting !== undefined && typeof native.greeting !== "string") throw new VoiceValidationError("deepgram: greeting must be a string.", "native.greeting");
      if (native.think !== undefined) {
        const type = native.think?.provider?.type;
        if (!type || !["open_ai", "anthropic", "google", "deepgram"].includes(type) || typeof native.think.provider.model !== "string") {
          throw new VoiceValidationError("deepgram: think.provider needs a type (open_ai, anthropic, google, deepgram) and a model.", "native.think");
        }
      }
      for (const key of Object.keys(native)) {
        if (!["voice", "speechEagerness", "think", "greeting"].includes(key)) {
          throw new VoiceValidationError(`deepgram: unknown session option "${key}".`, `native.${key}`);
        }
      }
    },

    async open(input) {
      const emitter = createEmitter();
      const audioListeners = new Set<(chunk: Uint8Array) => void>();
      const signalListeners = new Set<(signal: "interrupted") => void>();
      const emit = (event: VoiceEvent) => {
        emitter.emit({ id: randomUUID(), ...event, ...(event.raw !== undefined ? { raw: scrubRaw(event.raw, [apiKey]) } : {}) });
      };
      const signal = () => {
        for (const listener of [...signalListeners]) listener("interrupted");
      };

      let socket: MediaSocket | null = null;
      let ready = false;
      let closed = false;
      let asleep = false;
      let heldAwake = false;
      let lastActivityAt = now();
      let lastAudioAt = now();
      let loudFrames = 0;
      let sleepTimer: ReturnType<typeof setTimeout> | undefined;
      let keepAlive: ReturnType<typeof setInterval> | undefined;
      let waking: Promise<void> | null = null;
      const spoken: Spoken[] = [];
      const pending: PendingSpeech[] = [];
      const refused: PendingSpeech[] = [];
      const preroll: Uint8Array[] = [];
      const send = (payload: Record<string, unknown>) => {
        if (!socket || socket.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify(payload));
      };
      const noteActivity = () => {
        lastActivityAt = now();
        armSleep();
      };

      const connect = (): Promise<void> => {
        const ws = openSocket(DEEPGRAM_CONVERSE_URL, { Authorization: `Token ${apiKey}` });
        socket = ws;
        return new Promise<void>((resolve, reject) => {
          let settled = false;
          let settingsSent = false;
          // Deepgram sends Welcome before it accepts Settings. If it never does, try anyway.
          const welcomeTimer = setTimeout(sendSettings, 2_000);
          welcomeTimer.unref?.();
          function sendSettings(): void {
            if (settingsSent || closed) return;
            settingsSent = true;
            clearTimeout(welcomeTimer);
            send(buildSettings(input, spoken));
          }
          const fail = (error: VoiceAdapterError) => {
            clearTimeout(welcomeTimer);
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
              ws.close();
            } catch {}
            if (socket === ws) socket = null;
            reject(error);
          };
          const timer = setTimeout(() => fail(new VoiceAdapterError({ adapter: "deepgram", code: "connection_failed", message: "Deepgram did not answer in time." })), connectTimeoutMs);
          const onText = (raw: string) => {
            let message: Record<string, any>;
            try {
              message = JSON.parse(raw);
            } catch {
              return;
            }
            switch (message.type) {
              case "Welcome":
                sendSettings();
                return;
              case "SettingsApplied":
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  ready = true;
                  for (const frame of preroll.splice(0)) ws.send(Buffer.from(frame), { binary: true });
                  keepAlive = setInterval(() => {
                    if (closed || now() - lastAudioAt >= keepAliveMs) send({ type: "KeepAlive" });
                  }, keepAliveMs);
                  keepAlive.unref?.();
                  if (asleep) {
                    asleep = false;
                    emit({ type: "awake", raw: message });
                  } else {
                    emit({ type: "started", raw: message });
                  }
                  armSleep();
                  resolve();
                }
                return;
              case "ConversationText": {
                if (typeof message.content !== "string" || !message.content.trim()) return;
                const role = message.role === "user" ? "user" : "assistant";
                if (message.conversational_behavior !== "presence_check") noteActivity();
                const last = spoken.at(-1);
                if (last && last.role === role) last.text += message.content;
                else spoken.push({ role, text: message.content });
                emit({ type: role === "user" ? "heard" : "said", delta: message.content, complete: true, raw: message });
                return;
              }
              case "UserStartedSpeaking":
                noteActivity();
                signal();
                emit({ type: "interrupted", raw: message });
                return;
              case "AgentAudioDone":
                pending.length = 0;
                return;
              case "FunctionCallRequest": {
                noteActivity();
                for (const call of message.functions ?? []) {
                  const id = typeof call.id === "string" ? call.id : randomUUID();
                  if (call.name === DEEPGRAM_DELEGATE_FUNCTION) {
                    const request = typeof call.arguments?.request === "string" ? call.arguments.request : undefined;
                    emit({ type: "task", taskId: id, ...(request ? { request } : {}), raw: message });
                    send({ type: "FunctionCallResponse", id, name: DEEPGRAM_DELEGATE_FUNCTION, content: DELEGATE_RESPONSE });
                  } else {
                    emit({ type: "error", message: `Deepgram asked for an unknown function: ${String(call.name)}`, code: "NON_EXISTENT_FUNCTION_CALLED", raw: message });
                    send({ type: "FunctionCallResponse", id, name: String(call.name ?? ""), content: "That function does not exist." });
                  }
                }
                return;
              }
              case "FunctionCallCancelled":
                for (const call of message.functions ?? []) {
                  emit({ type: "error", message: "Deepgram discarded a hand-off because the user kept talking.", code: "FUNCTION_CALL_CANCELLED", raw: message });
                }
                return;
              case "InjectionRefused": {
                const oldest = pending.shift();
                if (oldest) refused.push(oldest);
                return;
              }
              case "Warning":
                return;
              case "Error": {
                const description = redact(String(message.description ?? "Deepgram voice agent error"), [apiKey]).slice(0, 240);
                // An error before Settings is applied means the line never opened: fail it with the reason.
                if (!settled) {
                  return fail(new VoiceAdapterError({ adapter: "deepgram", code: "provider_error", message: description, cause: message }));
                }
                emit({
                  type: "error",
                  code: typeof message.code === "string" ? message.code : "DEEPGRAM_ERROR",
                  message: description,
                  raw: message,
                });
                return;
              }
              default:
                return;
            }
          };

          ws.on("message", (data, isBinary) => {
            const chunk = rawToBytes(data);
            if (isBinary) {
              if (!ready) return;
              for (const listener of [...audioListeners]) listener(chunk);
              return;
            }
            onText(new TextDecoder().decode(chunk));
          });
          ws.on("unexpected-response", (status: number) => fail(handshakeError(status)));
          ws.on("error", (error) => {
            const clean = scrubError(error, [apiKey]);
            if (!settled) return fail(new VoiceAdapterError({ adapter: "deepgram", code: "connection_failed", message: `Could not reach Deepgram: ${clean}`, cause: error }));
            emit({ type: "error", message: clean });
          });
          ws.on("close", (code, reason) => {
            ready = false;
            if (keepAlive) clearInterval(keepAlive);
            if (!settled) {
              return fail(new VoiceAdapterError({ adapter: "deepgram", code: "connection_failed", message: "Deepgram closed the voice line before it was ready." }));
            }
            if (asleep || closed) return;
            closed = true;
            emit({ type: "closed", reason: reason.length > 0 ? reason.toString("utf8") : `code_${code}` });
          });
        });
      };

      const armSleep = () => {
        if (sleepTimer) clearTimeout(sleepTimer);
        sleepTimer = undefined;
        if (closed || asleep || heldAwake || !input.standby || sleepAfterMs <= 0) return;
        sleepTimer = setTimeout(sleep, Math.max(0, sleepAfterMs - (now() - lastActivityAt)));
        sleepTimer.unref?.();
      };

      const sleep = () => {
        if (closed || asleep || heldAwake || !ready) return armSleep();
        asleep = true;
        if (keepAlive) clearInterval(keepAlive);
        ready = false;
        loudFrames = 0;
        emit({ type: "standby" });
        const ws = socket;
        socket = null;
        try {
          ws?.close(1000, "standby");
        } catch {}
      };

      const wake = (): Promise<void> => {
        if (closed) return Promise.resolve();
        if (ready) return Promise.resolve();
        if (!waking) {
          waking = connect()
            .catch((error) => {
              emit({ type: "error", message: scrubError(error, [apiKey]) });
              asleep = true;
            })
            .finally(() => {
              waking = null;
            });
        }
        return waking;
      };

      try {
        await connect();
      } catch (error) {
        closed = true;
        throw error;
      }

      const say = (text: string, taskId?: string): Promise<Delivery> => {
        if (closed) return Promise.resolve("unknown");
        const item: PendingSpeech = { text, taskId };
        pending.push(item);
        noteActivity();
        const deliver = () =>
          new Promise<Delivery>((resolve) => {
            if (!ready || closed) return resolve("unknown");
            send({ type: "InjectAgentMessage", message: text, behavior: "queue" });
            resolve("accepted");
          });
        if (ready) return deliver();
        return wake().then(deliver);
      };

      const line: CallLine = {
        id: randomUUID(),
        connect: { kind: "relay" },
        onEvent(listener) {
          return emitter.onEvent(listener);
        },
        media: {
          sendAudio(chunk) {
            if (closed) return;
            lastAudioAt = now();
            if (!ready) {
              preroll.push(chunk);
              if (preroll.length > PREROLL_FRAMES) preroll.splice(0, preroll.length - PREROLL_FRAMES);
              if (asleep) {
                loudFrames = pcmLevel(chunk) >= wakeLevel ? loudFrames + 1 : 0;
                if (loudFrames >= 3) {
                  loudFrames = 0;
                  void wake();
                }
              }
              return;
            }
            socket!.send(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), { binary: true });
          },
          onAudio(listener) {
            audioListeners.add(listener);
            return () => void audioListeners.delete(listener);
          },
          onSignal(listener) {
            signalListeners.add(listener);
            return () => void signalListeners.delete(listener);
          },
        },
        say,
        // Deepgram has no silent channel: context becomes a prompt line that replaces the last one.
        context(text) {
          if (closed) return;
          noteActivity();
          send({ type: "UpdatePrompt", prompt: `[Background update. Later updates replace this one.] ${text}` });
        },
        instruct(text) {
          if (closed) return;
          noteActivity();
          send({ type: "UpdatePrompt", prompt: text });
        },
        keepAwake(held) {
          heldAwake = held;
          if (held) armSleep();
          else {
            lastActivityAt = now();
            armSleep();
          }
        },
        undelivered() {
          return [...refused, ...pending];
        },
        async close() {
          if (closed) return;
          closed = true;
          if (sleepTimer) clearTimeout(sleepTimer);
          if (keepAlive) clearInterval(keepAlive);
          const ws = socket;
          socket = null;
          try {
            ws?.close(1000, "hangup");
          } catch {}
        },
      };
      for (const item of input.openingSpeech) void say(item.text, item.taskId);
      armSleep();
      return line;
    },
  };
}

function rawToBytes(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return new Uint8Array(data as ArrayBuffer);
}
