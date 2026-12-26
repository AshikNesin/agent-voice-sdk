import type { VoiceEvent } from "./types.ts";

/**
 * Event fan-out that buffers events emitted before the first listener attaches,
 * so a `started` fired during `open()` is never lost.
 */
export function createEmitter() {
  const listeners = new Set<(event: VoiceEvent) => void>();
  const buffered: VoiceEvent[] = [];
  return {
    emit(event: VoiceEvent): void {
      if (listeners.size === 0) {
        buffered.push(event);
        if (buffered.length > 200) buffered.shift();
        return;
      }
      for (const listener of [...listeners]) listener(event);
    },
    onEvent(listener: (event: VoiceEvent) => void): () => void {
      listeners.add(listener);
      for (const event of buffered.splice(0)) listener(event);
      return () => void listeners.delete(listener);
    },
    get listenerCount(): number {
      return listeners.size;
    }
  };
}
