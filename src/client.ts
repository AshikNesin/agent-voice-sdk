import { VoiceAdapterError, VoiceValidationError } from "./errors.ts";
import type { CallLine, OpenCallInput, VoiceAdapter } from "./types.ts";

export interface VoiceClientOptions {
  /** Every adapter the server can use. */
  readonly adapters: readonly VoiceAdapter<any, any>[];
  /** Used when the browser does not ask for one. Defaults to the first adapter. */
  readonly defaultAdapter?: string;
  /** Tried in order, only when the previous adapter definitely did not start a call. */
  readonly fallback?: { readonly adapters: readonly string[] };
}

export interface OpenedLine {
  readonly adapter: VoiceAdapter<any, any>;
  readonly line: CallLine;
}

export interface OpenOptions {
  /** SDP offer for a given adapter, when several browser adapters use WebRTC. */
  readonly offerFor?: (adapterName: string) => string | undefined;
}

export interface VoiceClient {
  /** Adapter names in pick order. */
  readonly names: readonly string[];
  readonly defaultAdapter: string;
  get(name: string): VoiceAdapter<any, any>;
  /**
   * Validate and open a line. Moves down the fallback list only when the adapter
   * reports that the provider did not start a call, so a second billed call is impossible.
   */
  open(requested: string | undefined, input: OpenCallInput, options?: OpenOptions): Promise<OpenedLine>;
}

class VoiceClientImpl implements VoiceClient {
  readonly defaultAdapter: string;
  readonly #adapters = new Map<string, VoiceAdapter<any, any>>();
  readonly #fallback: readonly string[];

  constructor(options: VoiceClientOptions) {
    if (options.adapters.length === 0) {
      throw new Error("createVoiceClient needs at least one adapter.");
    }
    for (const adapter of options.adapters) {
      if (this.#adapters.has(adapter.name)) {
        throw new Error(`Two adapters are named "${adapter.name}".`);
      }
      this.#adapters.set(adapter.name, adapter);
    }
    this.defaultAdapter = options.defaultAdapter ?? options.adapters[0]!.name;
    this.#fallback = options.fallback?.adapters ?? [];
    for (const name of [this.defaultAdapter, ...this.#fallback]) this.get(name);
  }

  get names(): readonly string[] {
    return [...this.#adapters.keys()];
  }

  get(name: string): VoiceAdapter<any, any> {
    const adapter = this.#adapters.get(name);
    if (!adapter) {
      throw new Error(`Unknown voice adapter "${name}". Known: ${this.names.join(", ")}.`);
    }
    return adapter;
  }

  async open(requested: string | undefined, input: OpenCallInput, options?: OpenOptions): Promise<OpenedLine> {
    // Fallback applies to the default pick only; an explicit request stands alone.
    const primary = requested ?? this.defaultAdapter;
    const order = requested && requested !== this.defaultAdapter ? [primary] : [primary, ...this.#fallback];
    let lastError: unknown;
    for (const name of order) {
      const adapter = this.get(name);
      adapter.validate?.(input.session);
      const offer = options?.offerFor?.(name) ?? input.offer;
      if (adapter.media === "webrtc" && !offer) {
        throw new VoiceValidationError(`Adapter "${name}" carries audio over WebRTC and needs an SDP offer from the browser.`, "offer");
      }
      try {
        const line = await adapter.open(adapter.media === "webrtc" ? { ...input, offer } : { ...input, offer: undefined });
        return { adapter, line };
      } catch (error) {
        lastError = error;
        if (!(error instanceof VoiceAdapterError) || error.started || name === order.at(-1)) throw error;
      }
    }
    throw lastError;
  }
}

export function createVoiceClient(options: VoiceClientOptions): VoiceClient {
  return new VoiceClientImpl(options);
}
