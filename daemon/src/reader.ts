// What a read token may do (DRY-106): watch ticketed sessions, and nothing else.
//
// ITS OWN HANDLER, not an allowlist beside the router in server.ts. A request
// carrying an access token is answered here in full and never continues into the
// main chain, so a route added there tomorrow is refused to a reader without
// anybody remembering to refuse it. For the same reason there is no `Identity`
// anywhere in this file: with auth off, or one account, `ownedBy` is true of
// everybody, so a reader must never be a thing that question can be asked about.
import type * as http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { mentionsAccessToken } from "./auth/access-token-file.js";
import type { AccessTokens, Reader } from "./auth/access-tokens.js";
import { bearerFrom } from "./auth/tokens.js";
import { Backlog } from "./backlog.js";
import { describe, log } from "./log.js";
import type { SessionManager } from "./manager.js";
import type { EventMessage, ReaderSessionInfo } from "./protocol.js";
import type { PtySession } from "./session.js";
import { transcriptBody } from "./transcript-body.js";

/** Close code for a token that was revoked or ran out while it was connected. */
const CLOSE_TOKEN_DEAD = 4401;

/**
 * How often connected readers are checked, and how long a closed one has to go.
 * Together under five seconds, which is the promise: a revoked token stops
 * watching within that, however little its holder cooperates.
 */
const SWEEP_MS = 4 * 1000;
const CLOSE_GRACE_MS = 500;

/**
 * Nothing a reader sends is ever read, but `ws` buffers a whole frame before
 * anything can drop it, and its default ceiling is 100 MiB.
 */
const MAX_FRAME_BYTES = 4 * 1024;

const HEARTBEAT_MS = 25 * 1000;
const REFUSAL_LOG_EVERY_MS = 60 * 1000;
/** Bounds the limiter's memory; the paths in it are chosen by the caller. */
const REFUSAL_LOG_KEYS = 500;

const REFUSED = "this token can only watch sessions";
const BAD_TOKEN = "this access token is not valid here";

type Send = (res: http.ServerResponse, status: number, body: unknown) => void;
type RefuseUpgrade = (socket: Duplex, status: number, message: string) => void;

/** One open terminal or event stream, and how to end it. */
interface Connection {
  reader: Reader;
  what: string;
  close: () => void;
  cut: () => void;
}

/** What a reader is told about a session. Field by field: see ReaderSessionInfo. */
function readerInfo(session: PtySession): ReaderSessionInfo {
  const info = session.info();
  return {
    id: info.id,
    title: info.title,
    command: info.command,
    ticket: info.ticket,
    branch: info.branch,
    worktree: info.worktree,
    status: info.status,
    exitCode: info.exitCode,
    idle: info.idle,
    cols: info.cols,
    rows: info.rows,
    createdAt: info.createdAt,
    pendingPermissions: info.pendingPermissions,
    autonomous: info.autonomous,
    origin: info.origin,
    permissionMode: info.permissionMode,
    ownerName: info.ownerName,
    activity: info.activity,
    failure: info.failure,
    model: info.model,
    endReason: session.running ? undefined : session.ending().endReason,
  };
}

/** The routes that answer a caller with no credential, and so answer this one. */
function openToAnyone(method: string | undefined, pathname: string): boolean {
  if (method === "OPTIONS") return true;
  if (pathname === "/healthz" || pathname === "/readyz") return true;
  return pathname === "/api/auth/info" && method === "GET";
}

export class Readers {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly connections = new Set<Connection>();
  private sweeper?: NodeJS.Timeout;
  private readonly refusals = new Map<string, number>();

  constructor(
    private readonly manager: SessionManager,
    private readonly tokens: AccessTokens,
    private readonly send: Send,
    private readonly refuseUpgrade: RefuseUpgrade,
  ) {
    // Listening makes answering our job; see the same handler in server.ts.
    this.wss.on("wsClientError", (err, socket) => {
      log.warn("reader's websocket handshake failed", { err: err.message });
      this.refuseUpgrade(socket, 400, "bad websocket handshake");
    });
  }

  /**
   * Answer the request if it carries an access token. False means it doesn't,
   * and the ordinary routes should have it.
   *
   * Has to run before everything else in the request handler. With auth off
   * `Auth.identify` looks at no credential at all, so an access token that got
   * that far, a revoked one included, would be the owner.
   */
  handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
    if (openToAnyone(req.method, url.pathname)) return false;
    const caller = this.resolve(req, url);
    if (caller === "none") return false;
    if (caller === "bad") {
      this.logRefusal(null, req.method, url.pathname, 401);
      this.send(res, 401, { error: BAD_TOKEN });
      return true;
    }
    this.route(caller, req, res, url.pathname);
    return true;
  }

  /** The same, for a socket. */
  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
    const caller = this.resolve(req, url);
    if (caller === "none") return false;
    if (caller === "bad") {
      this.logRefusal(null, "upgrade", url.pathname, 401);
      this.refuseUpgrade(socket, 401, BAD_TOKEN);
      return true;
    }
    const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/attach$/);
    if (!match) {
      this.logRefusal(caller, "upgrade", url.pathname, 403);
      this.refuseUpgrade(socket, 403, REFUSED);
      return true;
    }
    const session = this.session(match[1]);
    if (!session) {
      this.logRefusal(caller, "upgrade", url.pathname, 404);
      this.refuseUpgrade(socket, 404, "unknown session");
      return true;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(caller, session, ws));
    return true;
  }

  /**
   * Whose token this is: a live reader, a token that must be refused, or none.
   *
   * Matched ANYWHERE in the header, not only as a well-formed bearer. "Sent an
   * access token badly" must not come out as "sent nothing", which on a daemon
   * with auth off is the owner. In the URL it is refused even when it is valid:
   * the one consumer can set headers, and URLs end up in logs.
   */
  private resolve(req: http.IncomingMessage, url: URL): Reader | "bad" | "none" {
    if (url.searchParams.getAll("token").some(mentionsAccessToken)) return "bad";
    const header = req.headers.authorization;
    if (!header || !mentionsAccessToken(header)) return "none";
    return this.tokens.reader(bearerFrom(header) ?? "") ?? "bad";
  }

  /** The session, if a reader may know it exists. */
  private session(id: string): PtySession | undefined {
    const session = this.manager.get(id);
    return session?.watchable ? session : undefined;
  }

  private route(
    reader: Reader,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): void {
    if (req.method === "GET") {
      if (pathname === "/api/sessions") {
        const sessions = this.manager.list().filter((s) => s.watchable).map(readerInfo);
        return this.send(res, 200, { sessions });
      }
      if (pathname === "/api/events") return this.events(reader, res);

      const one = pathname.match(/^\/api\/sessions\/([^/]+)\/(transcript|tools)$/);
      if (one) {
        const session = this.session(one[1]);
        if (!session) {
          // The same words an unknown id gets, so the answer does not say that
          // a session without a ticket exists.
          this.logRefusal(reader, req.method, pathname, 404);
          return this.send(res, 404, { error: `unknown session ${one[1]}` });
        }
        const body = one[2] === "tools" ? session.toolHistory() : transcriptBody(session);
        return this.send(res, 200, body);
      }
    }
    this.logRefusal(reader, req.method, pathname, 403);
    this.send(res, 403, { error: REFUSED });
  }

  private attach(reader: Reader, session: PtySession, ws: WebSocket): void {
    const drop = this.track({
      reader,
      what: "terminal",
      close: () => {
        session.detach(ws);
        ws.close(CLOSE_TOKEN_DEAD, "token no longer valid");
      },
      cut: () => ws.terminate(),
    });
    // Before anything is sent: an 'error' nobody listens for ends the process
    // (DRY-45). An oversized frame arrives here too, already closed with 1009.
    ws.on("error", (err: Error & { code?: string }) => {
      log.warn("reader socket error — dropping that reader", {
        id: session.id,
        consumer: reader.consumer,
        code: err.code,
        err: err.message,
      });
      session.detach(ws);
    });
    ws.on("close", () => {
      drop();
      session.detach(ws);
    });
    // No 'message' handler. Frames are dropped unread, so there is no switch
    // here for somebody to add a case to.
    session.attach(ws, reader.consumer);
  }

  private events(reader: Reader, res: http.ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const { manager } = this;
    const backlog = new Backlog();
    /** Gates this stream has been told are open. */
    const told = new Set<string>();

    const put = (frame: string): void => {
      if (res.writableEnded || res.destroyed) return;
      res.write(frame);
      if (!backlog.exceeded(res.writableLength)) return;
      log.warn("reader fell behind — ending its event stream", {
        consumer: reader.consumer,
        queued: res.writableLength,
      });
      // Not end(): that would keep everything queued for a peer not reading it.
      stop();
      res.destroy();
    };
    const write = (event: EventMessage): void => put(`data: ${JSON.stringify(event)}\n\n`);

    const subscriptions = [
      manager.onGate((event) => {
        // A user's stream gets every resolution (see server.ts). Here that would
        // hand out the ids of sessions this token may not know about, so it is
        // only the ones this stream was told were open. That also covers a
        // session killed mid-gate, which has already left the registry.
        if (event.type === "gate-resolved") {
          if (told.delete(event.requestId)) write(event);
          return;
        }
        if (event.type !== "gate-open" || !this.session(event.sessionId)) return;
        told.add(event.gate.requestId);
        write(event);
      }),
      // Asked of the session itself: a killed one is gone from the registry.
      manager.onSessionEnd((session) => {
        if (!session.watchable) return;
        const { exitCode, endReason } = session.ending();
        write({
          type: "session-exit",
          sessionId: session.id,
          status: "exited",
          exitCode: exitCode ?? null,
          endReason,
        });
      }),
      manager.onToolCall((session, call) => {
        if (session.watchable) write({ type: "tool-call", sessionId: session.id, call });
      }),
    ];
    const heartbeat = setInterval(() => put(": ping\n\n"), HEARTBEAT_MS);
    heartbeat.unref?.();

    const drop = this.track({
      reader,
      what: "events",
      close: () => {
        stop();
        res.end();
      },
      cut: () => res.destroy(),
    });
    const stop = (): void => {
      for (const unsubscribe of subscriptions) unsubscribe();
      clearInterval(heartbeat);
    };
    // Load-bearing, as in server.ts: an unhandled 'error' here ends the process.
    res.on("error", (err) => {
      log.warn("reader event stream errored", { consumer: reader.consumer, ...describe(err) });
      stop();
    });
    res.on("close", () => {
      stop();
      drop();
      log.info("reader left the event stream", { consumer: reader.consumer });
    });
    log.info("reader joined the event stream", { consumer: reader.consumer });

    const gates = manager
      .list()
      .filter((s) => s.watchable)
      .flatMap((s) => s.pendingGates().map((gate) => ({ sessionId: s.id, gate })));
    for (const { gate } of gates) told.add(gate.requestId);
    const snapshot: EventMessage = { type: "gate-snapshot", serverNow: Date.now(), gates };
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    backlog.startAt(res.writableLength);
  }

  /** Remember a connection so the sweep can end it. Returns the forgetting. */
  private track(connection: Connection): () => void {
    this.connections.add(connection);
    this.sweeper ??= setInterval(() => this.sweep(), SWEEP_MS);
    this.sweeper.unref?.();
    return () => {
      this.connections.delete(connection);
      if (this.connections.size > 0) return;
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    };
  }

  /**
   * End the connections whose token has gone. On a timer rather than only when
   * the file changes, because an expiry passing changes nothing on disk.
   */
  private sweep(): void {
    this.tokens.refresh();
    for (const connection of this.connections) {
      if (this.tokens.stillLive(connection.reader)) continue;
      // Forgotten once, here, so a slow goodbye is not closed twice.
      this.connections.delete(connection);
      log.warn("read token revoked or expired — closing", {
        consumer: connection.reader.consumer,
        what: connection.what,
      });
      connection.close();
      setTimeout(connection.cut, CLOSE_GRACE_MS).unref?.();
    }
  }

  /**
   * One line per token and path per minute. Tokens that name nobody share one
   * key: whoever is guessing picks the paths, and must not pick the log's size.
   */
  private logRefusal(
    reader: Reader | null,
    method: string | undefined,
    pathname: string,
    status: number,
  ): void {
    const now = Date.now();
    const key = reader ? `${reader.hash} ${method} ${pathname}` : "bad";
    if (now - (this.refusals.get(key) ?? -Infinity) < REFUSAL_LOG_EVERY_MS) return;
    if (this.refusals.size >= REFUSAL_LOG_KEYS) {
      for (const [k, at] of this.refusals) {
        if (now - at >= REFUSAL_LOG_EVERY_MS) this.refusals.delete(k);
      }
      if (this.refusals.size >= REFUSAL_LOG_KEYS) return;
    }
    this.refusals.set(key, now);
    log.warn("access token refused", {
      consumer: reader?.consumer,
      method,
      // Somebody will paste one into the path sooner or later.
      path: mentionsAccessToken(pathname) ? "(contains a token)" : pathname.slice(0, 200),
      status,
    });
  }
}
