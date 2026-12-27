/**
 * Minimal browser audio stand-ins: just enough of AudioContext, RTCPeerConnection,
 * Audio and WebSocket for the media layer to run under node --test.
 */
export class FakeAnalyser {
  fftSize = 512;
  readonly connectedTo: unknown[] = [];
  level = 0;
  connect(node: unknown) {
    this.connectedTo.push(node);
    return node;
  }
  disconnect() {
    this.connectedTo.length = 0;
  }
  getFloatTimeDomainData(array: Float32Array) {
    array.fill(this.level);
  }
}

export class FakeSource {
  readonly kind: string;
  readonly arg: unknown;
  constructor(kind: string, arg: unknown) {
    this.kind = kind;
    this.arg = arg;
  }
  connect(node: unknown) {
    return node;
  }
  disconnect() {}
}

export class FakeGain {
  gain = { value: 1 };
  connect(node: unknown) {
    return node;
  }
  disconnect() {}
}

export class FakeBuffer {
  readonly channels: number;
  readonly length: number;
  readonly sampleRate: number;
  data: Float32Array;
  constructor(channels: number, length: number, sampleRate: number) {
    this.channels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.data = new Float32Array(length);
  }
  copyToChannel(samples: Float32Array) {
    this.data.set(samples);
  }
  get duration() {
    return this.length / this.sampleRate;
  }
}

export class FakeBufferSource {
  buffer: FakeBuffer | null = null;
  onended: (() => void) | null = null;
  started = false;
  stopped = false;
  when = 0;
  readonly ctx: FakeAudioContext;
  constructor(ctx: FakeAudioContext) {
    this.ctx = ctx;
  }
  connect(node: unknown) {
    return node;
  }
  start(when: number) {
    this.started = true;
    this.when = when;
    this.ctx.started.push(this);
  }
  stop() {
    this.stopped = true;
    this.onended?.();
  }
}

export class FakeProcessor {
  onaudioprocess: ((event: { inputBuffer: { getChannelData(ch: number): Float32Array } }) => void) | null = null;
  readonly ctx: FakeAudioContext;
  readonly size: number;
  constructor(ctx: FakeAudioContext, size: number) {
    this.ctx = ctx;
    this.size = size;
  }
  connect(node: unknown) {
    return node;
  }
  disconnect() {}
  /** Feed one buffer of the given amplitude through the capture path. */
  feed(amplitude = 0.5) {
    const data = new Float32Array(this.size);
    for (let i = 0; i < data.length; i++) data[i] = Math.sin(i / 5) * amplitude;
    this.onaudioprocess?.({ inputBuffer: { getChannelData: () => data } });
  }
}

export class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state: "running" | "suspended" = "running";
  sampleRate: number;
  currentTime = 0;
  destination = { name: "destination" };
  closed = false;
  readonly started: FakeBufferSource[] = [];
  readonly buffers: FakeBuffer[] = [];
  readonly processors: FakeProcessor[] = [];

  constructor(options: { sampleRate?: number; state?: "suspended" } = {}) {
    this.sampleRate = options.sampleRate ?? 48_000;
    this.state = options.state ?? "running";
    FakeAudioContext.instances.push(this);
  }
  createMediaStreamSource(stream: unknown) {
    return new FakeSource("stream", stream);
  }
  createAnalyser() {
    return new FakeAnalyser();
  }
  createScriptProcessor(size: number) {
    const processor = new FakeProcessor(this, size);
    this.processors.push(processor);
    return processor;
  }
  createGain() {
    return new FakeGain();
  }
  createBuffer(channels: number, length: number, sampleRate: number) {
    const buffer = new FakeBuffer(channels, length, sampleRate);
    this.buffers.push(buffer);
    return buffer;
  }
  createBufferSource() {
    return new FakeBufferSource(this);
  }
  async resume() {
    this.state = "running";
  }
  async close() {
    this.closed = true;
  }
}

export class FakeTrack {
  enabled = true;
  stopped = false;
  readonly kind: string;
  constructor(kind = "audio") {
    this.kind = kind;
  }
  stop() {
    this.stopped = true;
  }
}

export class FakeStream {
  readonly tracks: FakeTrack[];
  constructor(tracks: FakeTrack[] = [new FakeTrack()]) {
    this.tracks = tracks;
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === "audio");
  }
  getTracks() {
    return this.tracks;
  }
}

export class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  readyState = "new";
  iceGatheringState = "new";
  connectionState = "new";
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  ontrack: ((event: { streams: unknown[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  tracks: Array<[FakeTrack, FakeStream]> = [];
  closed = false;
  constructor() {
    FakePeerConnection.instances.push(this);
  }
  addTrack(track: FakeTrack, stream: FakeStream) {
    this.tracks.push([track, stream]);
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0\r\no=fake offer" };
  }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.localDescription = d;
    this.iceGatheringState = "complete";
  }
  async setRemoteDescription(d: { type: string; sdp: string }) {
    this.remoteDescription = d;
    this.connectionState = "connecting";
  }
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.closed = true;
  }
  /** Test helper: the remote track arrives. */
  receiveTrack(stream: MediaStream | FakeStream) {
    this.ontrack?.({ streams: [stream] });
  }
  fail() {
    this.connectionState = "failed";
    this.onconnectionstatechange?.();
  }
}

export class FakeAudioElement {
  static instances: FakeAudioElement[] = [];
  autoplay = false;
  volume = 1;
  srcObject: unknown = null;
  paused = true;
  played = 0;
  constructor() {
    FakeAudioElement.instances.push(this);
  }
  async play() {
    this.paused = false;
    this.played += 1;
  }
  pause() {
    this.paused = true;
  }
}

export class FakeBrowserSocket {
  static instances: FakeBrowserSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  binaryType = "blob";
  readyState = 0;
  sent: Array<{ data: unknown; binary: boolean }> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeBrowserSocket.instances.push(this);
  }
  send(data: unknown) {
    this.sent.push({ data, binary: typeof data !== "string" });
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(data: unknown) {
    this.onmessage?.({ data });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

export function installBrowserGlobals(sampleRate = 48_000): () => void {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const set = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  FakeAudioContext.instances = [];
  FakePeerConnection.instances = [];
  FakeAudioElement.instances = [];
  FakeBrowserSocket.instances = [];
  set("AudioContext", FakeAudioContext);
  set("RTCPeerConnection", FakePeerConnection);
  set("Audio", FakeAudioElement);
  set("WebSocket", FakeBrowserSocket);
  set("navigator", { mediaDevices: { getUserMedia: async () => new FakeStream() } });
  return () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}
