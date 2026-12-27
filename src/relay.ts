import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { RELAY_SAMPLE_RATE, type MediaRelay } from "./types.ts";

export interface TicketGrant {
  readonly callId: string;
  readonly owner: string;
}

/** One-time, short-lived tickets bound to a call. Redeeming twice fails. */
export function createTicketStore(options: { ttlMs?: number; maxPerOwner?: number } = {}) {
  const ttlMs = options.ttlMs ?? 30_000;
  const maxPerOwner = options.maxPerOwner ?? 10;
  const tickets = new Map<string, { grant: TicketGrant; expiresAt: number }>();
  return {
    issue(grant: TicketGrant): string {
      const now = Date.now();
      for (const [key, entry] of tickets) if (entry.expiresAt <= now) tickets.delete(key);
      let count = 0;
      for (const entry of tickets.values()) if (entry.grant.owner === grant.owner) count += 1;
      if (count >= maxPerOwner) throw new Error("Too many pending voice connections.");
      const ticket = randomBytes(24).toString("base64url");
      tickets.set(ticket, { grant, expiresAt: now + ttlMs });
      return ticket;
    },
    redeem(ticket: string): TicketGrant | null {
      const entry = tickets.get(ticket);
      if (!entry) return null;
      tickets.delete(ticket);
      if (entry.expiresAt <= Date.now()) return null;
      return entry.grant;
    },
    get size(): number {
      return tickets.size;
    },
  };
}

export type RelayLookup = (callId: string) => { readonly owner: string; readonly media: MediaRelay } | null;

export interface RelayOptions {
  readonly path: string;
  readonly lookup: RelayLookup;
  /** Default: the Origin header's host must match the request's Host. */
  readonly isOriginAllowed?: (origin: string | undefined, req: IncomingMessage) => boolean;
  readonly maxPayloadBytes?: number;
}

export { RELAY_SAMPLE_RATE };
/** Text frame the relay sends when the provider noticed the user interrupted. */
export const RELAY_INTERRUPTED = JSON.stringify({ type: "interrupted" });
const RELAY_READY = JSON.stringify({ type: "ready" });
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

export function defaultOriginAllowed(origin: string | undefined, req: IncomingMessage): boolean {
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** Upgrade requests on `path` whose ticket is valid into an audio relay for the call's line. */
export function attachRelay(server: Server, options: RelayOptions): { close(): void } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: options.maxPayloadBytes ?? 512 * 1024 });
  const pattern = new RegExp(`^${options.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  const isOriginAllowed = options.isOriginAllowed ?? defaultOriginAllowed;

  const onUpgrade = (req: IncomingMessage, socket: import("node:net").Socket, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    if (!pattern.test(url.pathname)) return;
    const fail = (status: string) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (!isOriginAllowed(req.headers.origin, req)) return fail("403 Forbidden");
    const found = options.lookup(url.searchParams.get("ticket") ?? "");
    if (!found) return fail("401 Unauthorized");
    wss.handleUpgrade(req, socket, head, (ws) => relay(ws, found.media));
  };
  server.on("upgrade", onUpgrade);

  return {
    close() {
      server.off("upgrade", onUpgrade);
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}

function relay(ws: WebSocket, media: MediaRelay): void {
  let open = true;
  const send = (payload: string) => {
    if (open && ws.readyState === ws.OPEN && ws.bufferedAmount < MAX_BUFFERED_BYTES) ws.send(payload);
  };
  const offAudio = media.onAudio((chunk) => {
    if (open && ws.readyState === ws.OPEN && ws.bufferedAmount < MAX_BUFFERED_BYTES) ws.send(chunk, { binary: true });
  });
  const offSignal = media.onSignal((signal) => {
    if (signal === "interrupted") send(RELAY_INTERRUPTED);
  });
  ws.on("message", (data, isBinary) => {
    if (!isBinary) return;
    try {
      media.sendAudio(data as Buffer);
    } catch {
      // The line is gone; the close handler cleans up.
    }
  });
  ws.on("close", cleanup);
  ws.on("error", cleanup);
  send(RELAY_READY);

  function cleanup(): void {
    if (!open) return;
    open = false;
    offAudio();
    offSignal();
  }
}
