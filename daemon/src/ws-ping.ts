import type { WebSocketServer } from "ws";

/**
 * Ping every socket of `wss` (DRY-131). A terminal nobody is typing into sends
 * nothing, and a proxy on the way closes a connection that stays silent
 * (Cloudflare, at about 100 s). `everyMs` of 0 turns it off.
 *
 * Only a ping: nothing is closed for a pong that does not come back.
 */
export function keepAlive(wss: WebSocketServer, everyMs: number): void {
  if (!everyMs) return;
  setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.readyState === ws.OPEN) ws.ping();
    }
  }, everyMs).unref();
}
