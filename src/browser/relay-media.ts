import { RELAY_SAMPLE_RATE } from "../types.ts";
import type { BrowserMedia, BrowserMediaContext } from "./types.ts";

const PROCESSOR_SIZE = 4_096;
const LEVEL_INTERVAL_MS = 50;
const MAX_PLAYBACK_LAG_S = 1;
const MAX_PREROLL_FRAMES = 24;
export const RELAY_READY = JSON.stringify({ type: "ready" });
export const RELAY_INTERRUPTED = JSON.stringify({ type: "interrupted" });

function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0;
}

function resample(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const next = Math.min(samples.length - 1, index + 1);
    const mix = position - index;
    out[i] = samples[index]! * (1 - mix) + samples[next]! * mix;
  }
  return out;
}

export function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i]! * 32768)));
  return out;
}

export function int16ToFloat(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(bytes.byteLength >> 1);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

/**
 * Microphone in, provider audio out, over one WebSocket to the server relay.
 * Sends 24 kHz mono PCM16; plays back what comes; stops playback on an `interrupted` frame.
 */
export function openRelayMedia(input: { readonly url: string }, ctx: BrowserMediaContext): BrowserMedia {
  const AudioCtor = ctx.createContext ?? (() => new AudioContext());
  const context = AudioCtor();
  if (context.state === "suspended") {
    void context.resume().catch(() => {});
  }

  const source = context.createMediaStreamSource(ctx.stream);
  const micAnalyser = context.createAnalyser();
  micAnalyser.fftSize = 512;
  source.connect(micAnalyser);
  // ScriptProcessor is deprecated but works everywhere without a worker file; the silent gain keeps it scheduled.
  const processor = context.createScriptProcessor(PROCESSOR_SIZE, 1, 1);
  micAnalyser.connect(processor);
  const silence = context.createGain();
  silence.gain.value = 0;
  processor.connect(silence).connect(context.destination);

  const playback = context.createGain();
  const botAnalyser = context.createAnalyser();
  botAnalyser.fftSize = 512;
  playback.connect(botAnalyser).connect(context.destination);

  const socket = (ctx.createSocket ?? ((url: string) => new WebSocket(url)))(input.url);
  socket.binaryType = "arraybuffer";
  const micWindow = new Float32Array(micAnalyser.fftSize);
  const botWindow = new Float32Array(botAnalyser.fftSize);
  const playing = new Set<AudioBufferSourceNode>();
  const preroll: ArrayBuffer[] = [];
  let nextStart = context.currentTime;
  let connected = false;
  let closed = false;
  let intentional = false;

  const stopPlayback = () => {
    for (const node of playing) node.stop();
    playing.clear();
    nextStart = context.currentTime;
  };

  processor.onaudioprocess = (event) => {
    const inputBuffer = event.inputBuffer.getChannelData(0);
    if (ctx.isMuted()) return;
    const pcm = floatToInt16(resample(inputBuffer, context.sampleRate, RELAY_SAMPLE_RATE));
    const frame = pcm.buffer.slice(0) as ArrayBuffer;
    if (!connected || socket.readyState !== WebSocket.OPEN) {
      preroll.push(frame);
      if (preroll.length > MAX_PREROLL_FRAMES) preroll.splice(0, preroll.length - MAX_PREROLL_FRAMES);
      return;
    }
    socket.send(frame);
  };

  let levelTimer: ReturnType<typeof setTimeout> | null = null;
  const sampleLevels = () => {
    micAnalyser.getFloatTimeDomainData(micWindow);
    botAnalyser.getFloatTimeDomainData(botWindow);
    ctx.onLevels({ mic: rms(micWindow), bot: rms(botWindow) });
    levelTimer = setTimeout(sampleLevels, LEVEL_INTERVAL_MS);
  };
  levelTimer = setTimeout(sampleLevels, LEVEL_INTERVAL_MS);

  const play = (bytes: Uint8Array) => {
    const samples = int16ToFloat(bytes);
    if (samples.length === 0) return;
    const buffer = context.createBuffer(1, samples.length, RELAY_SAMPLE_RATE);
    buffer.copyToChannel(new Float32Array(samples), 0);
    if (nextStart < context.currentTime - MAX_PLAYBACK_LAG_S) nextStart = context.currentTime + 0.02;
    if (nextStart < context.currentTime) nextStart = context.currentTime;
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(playback);
    node.onended = () => playing.delete(node);
    playing.add(node);
    node.start(nextStart);
    nextStart += buffer.duration;
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (levelTimer !== null) clearTimeout(levelTimer);
    processor.onaudioprocess = null;
    ctx.onMeters?.({ mic: null, bot: null });
    stopPlayback();
    for (const node of [source, micAnalyser, processor, silence, playback, botAnalyser]) node.disconnect();
    void context.close().catch(() => {});
  };

  socket.onopen = () => {
    connected = true;
    for (const frame of preroll.splice(0)) socket.send(frame);
  };
  socket.onmessage = (message) => {
    if (typeof message.data === "string") {
      if (message.data.includes('"interrupted"')) {
        stopPlayback();
        ctx.onInterrupted();
      }
      return;
    }
    if (!closed) play(new Uint8Array(message.data as ArrayBuffer));
  };
  socket.onerror = () => {};
  socket.onclose = () => {
    cleanup();
    if (!intentional) ctx.onClosed();
  };
  ctx.onLevels({ mic: 0, bot: 0 });
  ctx.onMeters?.({ mic: micAnalyser, bot: botAnalyser });

  return {
    close() {
      intentional = true;
      cleanup();
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
    },
  };
}

export { RELAY_SAMPLE_RATE };
