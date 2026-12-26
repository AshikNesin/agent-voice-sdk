import { SPEAKING_LEVEL } from "./types.ts";
import { rms } from "./media.ts";

export const DUCK_VOLUME = 0.15;
export const FULL_VOLUME = 1;
const SPEECH_HOLD_MS = 120;
const QUIET_RESTORE_MS = 600;
const MIN_MIC_SPEECH_LEVEL = 0.03;
const ECHO_MARGIN_RATIO = 1.8;
const ECHO_MARGIN_FLOOR = 0.02;
const RELEASE_MARGIN_RATIO = 1.3;
const RELEASE_MARGIN_FLOOR = 0.01;
const BASELINE_ALPHA = 0.12;
const SAMPLE_INTERVAL_MS = 30;

export interface DuckingState {
  readonly ducked: boolean;
  readonly volume: number;
  readonly echoBaseline: number;
  readonly speechForMs: number;
  readonly quietForMs: number;
  readonly wasPlaying: boolean;
}

export interface DuckingSample {
  readonly micLevel: number;
  readonly remoteLevel: number;
  readonly muted: boolean;
  readonly dtMs: number;
}

export function createDuckingState(): DuckingState {
  return { ducked: false, volume: FULL_VOLUME, echoBaseline: 0, speechForMs: 0, quietForMs: 0, wasPlaying: false };
}

/**
 * Lowers remote playback when the user talks over it, above the echo the microphone
 * picks up from the speaker. Pure, so it is tested without a browser.
 */
export function stepDucking(state: DuckingState, sample: DuckingSample): DuckingState {
  const dtMs = Math.max(0, sample.dtMs);
  const playing = sample.remoteLevel >= SPEAKING_LEVEL;
  const restored = { ...state, ducked: false, volume: FULL_VOLUME, speechForMs: 0, quietForMs: 0, wasPlaying: playing };

  if (sample.muted) {
    if (!state.ducked) return { ...state, speechForMs: 0, quietForMs: 0, wasPlaying: playing };
    const quietForMs = state.quietForMs + dtMs;
    return quietForMs >= QUIET_RESTORE_MS ? restored : { ...state, speechForMs: 0, quietForMs, wasPlaying: playing };
  }

  if (state.ducked) {
    const release = Math.max(MIN_MIC_SPEECH_LEVEL, state.echoBaseline * RELEASE_MARGIN_RATIO + RELEASE_MARGIN_FLOOR);
    if (playing && sample.micLevel >= release) return { ...state, quietForMs: 0, wasPlaying: playing };
    const quietForMs = state.quietForMs + dtMs;
    return quietForMs >= QUIET_RESTORE_MS ? restored : { ...state, quietForMs, wasPlaying: playing };
  }

  if (!playing) {
    const echoBaseline = state.echoBaseline === 0 ? sample.micLevel : state.echoBaseline * (1 - BASELINE_ALPHA) + sample.micLevel * BASELINE_ALPHA;
    return { ...state, echoBaseline, speechForMs: 0, quietForMs: 0, wasPlaying: false };
  }

  if (!state.wasPlaying) {
    return { ...state, echoBaseline: Math.max(state.echoBaseline, sample.micLevel), speechForMs: 0, quietForMs: 0, wasPlaying: true };
  }

  const trigger = Math.max(MIN_MIC_SPEECH_LEVEL, state.echoBaseline * ECHO_MARGIN_RATIO + ECHO_MARGIN_FLOOR);
  if (sample.micLevel >= trigger) {
    const speechForMs = state.speechForMs + dtMs;
    if (speechForMs >= SPEECH_HOLD_MS) return { ...state, ducked: true, volume: DUCK_VOLUME, speechForMs: 0, quietForMs: 0, wasPlaying: true };
    return { ...state, speechForMs, quietForMs: 0, wasPlaying: true };
  }

  const echoBaseline = state.echoBaseline * (1 - BASELINE_ALPHA) + sample.micLevel * BASELINE_ALPHA;
  return { ...state, echoBaseline, speechForMs: 0, quietForMs: 0, wasPlaying: true };
}

/**
 * Measures microphone and remote playback levels, reports them, and ducks an audio
 * element when the user speaks over it. Returns the stop function.
 */
export function attachLevelMonitor(input: {
  readonly createContext?: () => AudioContext;
  readonly micStream: MediaStream;
  readonly remoteStream: MediaStream;
  readonly audio: HTMLAudioElement | null;
  readonly isMuted: () => boolean;
  readonly onLevels?: (levels: { mic: number; bot: number }) => void;
  readonly onMeters?: (meters: { mic: AnalyserNode | null; bot: AnalyserNode | null }) => void;
}): () => void {
  const AudioCtor = input.createContext ?? (() => new AudioContext());
  let context: AudioContext;
  try {
    context = AudioCtor();
  } catch {
    return () => {};
  }
  let micAnalyser: AnalyserNode;
  let botAnalyser: AnalyserNode;
  try {
    micAnalyser = context.createAnalyser();
    micAnalyser.fftSize = 512;
    botAnalyser = context.createAnalyser();
    botAnalyser.fftSize = 512;
    context.createMediaStreamSource(input.micStream).connect(micAnalyser);
    context.createMediaStreamSource(input.remoteStream).connect(botAnalyser);
  } catch {
    void context.close().catch(() => {});
    return () => {};
  }
  input.onMeters?.({ mic: micAnalyser, bot: botAnalyser });
  const micBuffer = new Float32Array(micAnalyser.fftSize);
  const botBuffer = new Float32Array(botAnalyser.fftSize);
  let state = createDuckingState();
  let last = performance.now();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const tick = () => {
    if (stopped) return;
    const now = performance.now();
    const dtMs = now - last;
    last = now;
    const micLevel = input.isMuted() ? 0 : rms(micAnalyser, micBuffer);
    const botLevel = rms(botAnalyser, botBuffer);
    input.onLevels?.({ mic: micLevel, bot: botLevel });
    state = stepDucking(state, { micLevel, remoteLevel: botLevel, muted: input.isMuted(), dtMs });
    if (input.audio) input.audio.volume = state.volume;
    timer = setTimeout(tick, SAMPLE_INTERVAL_MS);
  };
  timer = setTimeout(tick, SAMPLE_INTERVAL_MS);

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    input.onMeters?.({ mic: null, bot: null });
    input.onLevels?.({ mic: 0, bot: 0 });
    if (input.audio) input.audio.volume = FULL_VOLUME;
    void context.close().catch(() => {});
  };
}
