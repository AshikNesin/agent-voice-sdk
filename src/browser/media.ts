import { VoiceMicError, errorText } from "../errors.ts";

export const ICE_GATHER_TIMEOUT_MS = 1_500;

/** Map a `getUserMedia` failure to the three cases a user can act on. */
export function micError(error: unknown): VoiceMicError {
  const name = error instanceof DOMException || (typeof DOMException !== "undefined" && error instanceof Error) ? error.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return new VoiceMicError("permission_denied", "Microphone permission was denied. Allow mic access in your browser and try again.");
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return new VoiceMicError("no_device", "No microphone was found. Connect a microphone and try again.");
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return new VoiceMicError("busy", "Your microphone is busy in another app. Close it there and try again.");
  }
  return new VoiceMicError("unsupported", `Could not open your microphone: ${errorText(error)}`);
}

export async function openMic(): Promise<MediaStream> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new VoiceMicError("unsupported", "This browser does not support microphone access.");
  }
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (error) {
    throw micError(error);
  }
}

export function applyMute(stream: MediaStream, muted: boolean): void {
  for (const track of stream.getAudioTracks()) track.enabled = !muted;
}

export interface PreparedPeer {
  readonly pc: RTCPeerConnection;
  readonly offerSdp: string;
}

async function waitForIce(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    const timer = setTimeout(done, ICE_GATHER_TIMEOUT_MS);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

export function requirePeerConnection(): void {
  if (typeof RTCPeerConnection === "undefined") throw new VoiceMicError("unsupported", "This browser does not support WebRTC voice calls.");
}

/** A peer connection carrying the microphone, with a complete local offer. */
export async function preparePeer(stream: MediaStream, muted: boolean): Promise<PreparedPeer> {
  requirePeerConnection();
  const pc = new RTCPeerConnection();
  applyMute(stream, muted);
  for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIce(pc);
  const offerSdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
  if (!offerSdp) {
    pc.close();
    throw new Error("Could not build a WebRTC offer.");
  }
  return { pc, offerSdp };
}

export function closePeer(pc: RTCPeerConnection | null): void {
  if (!pc) return;
  pc.onconnectionstatechange = null;
  pc.ontrack = null;
  try {
    pc.close();
  } catch {}
}

/** Root-mean-square of an analyser's current window. */
export function rms(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) sum += buffer[i]! * buffer[i]!;
  return Math.sqrt(sum / buffer.length);
}
