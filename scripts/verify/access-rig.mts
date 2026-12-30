// What the two access-token harnesses share (DRY-106, DRY-109): daemons in each
// auth mode, a client that can present any credential, and the route list taken
// out of server.ts. read-token.mts explains the rig and is where to start.
//
// THE ROUTE LIST COMES OUT OF server.ts. Every mention of `pathname` there has to
// be a shape `routesOf` understands, or the run fails: a route added next year is
// covered without anybody editing these files, or says that it isn't.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, "../..");
export const ROOT = path.resolve(process.env.DAEMON_ROOT ?? REPO);
export const PORT = Number(process.env.PORT ?? 4422);
export const DATABASE_URL = process.env.DRY145_DATABASE_URL ?? process.env.DRY106_DATABASE_URL;
export const ONLY = process.env.ONLY?.split(",");
/**
 * Three times the default, for read-token.mts: the replay of a full ring has to
 * be larger than the backlog limit PLUS whatever the kernel buffers for a peer
 * that isn't reading, or counting it toward the limit (a mutation) would go
 * unnoticed.
 */
export const RING_BYTES = 3 * 1024 * 1024;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const tally = { passes: 0, failures: 0, skipped: 0 };
/** Which run the checks belong to, for their lines. */
let where = "";
export const inRun = (label: string): void => void (where = label);
export const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  [${where}] ${n}${d ? ` — ${d}` : ""}`);
  if (ok) tally.passes++;
  else tally.failures++;
};
export const skip = (n: string, why: string): void => {
  console.log(`  SKIP  ${n} — ${why}`);
  tally.skipped++;
};

// The daemon's own copy, because Node's built-in WebSocket can neither send a
// header nor stop reading. Restated because scripts/ does not depend on `ws`.
export interface Ws {
  readyState: number;
  on(event: "message", fn: (data: Buffer) => void): void;
  on(event: "close", fn: (code: number) => void): void;
  on(event: "open", fn: () => void): void;
  on(event: "error", fn: (err: Error) => void): void;
  on(event: "unexpected-response", fn: (req: unknown, res: http.IncomingMessage) => void): void;
  send(data: string): void;
  pause(): void;
  resume(): void;
  terminate(): void;
}
const WebSocketClient = createRequire(path.join(REPO, "daemon/package.json"))("ws") as new (
  url: string,
  opts: { headers: Record<string, string>; perMessageDeflate: boolean },
) => Ws;

// --- rig --------------------------------------------------------------------

export const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
const LOG = `${VERIFY}/daemon.log`;
for (const dir of ["bin", "tmp", "cwd-marker"]) fs.mkdirSync(`${VERIFY}/${dir}`);
export const CWD = `${VERIFY}/cwd-marker`;
// Does nothing: the hook bodies are POSTed from here, so no real CLI runs.
fs.writeFileSync(`${VERIFY}/bin/claude`, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });

export interface Mode {
  label: string;
  auth: "off" | "single" | "multi";
  db: boolean;
}
/** Every token this run issued, to look for in the log at the end. */
export const issued: string[] = [];
export const PASSWORD = crypto.randomBytes(12).toString("hex");

/**
 * A database of its own for each run. The first account is seeded once per
 * database, so a second run on the same one could not sign in with its password.
 */
export async function freshDatabase(): Promise<string> {
  const { Client: Pg } = createRequire(path.join(REPO, "daemon/package.json"))("pg") as {
    Client: new (url: string) => {
      connect(): Promise<void>;
      query(sql: string): Promise<unknown>;
      end(): Promise<void>;
    };
  };
  const name = `access_token_${crypto.randomBytes(6).toString("hex")}`;
  const admin = new Pg(DATABASE_URL!);
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${name}`;
  return url.href;
}

export const daemons = new Set<ChildProcess>();

export function env(port: number, extra: Record<string, string>): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")),
  );
  return {
    ...clean,
    PATH: `${VERIFY}/bin:${process.env.PATH}`,
    // The CLI's settings files go in os.tmpdir(), which prod shares.
    TMPDIR: `${VERIFY}/tmp`,
    DRYDOCK_PORT: String(port),
    DRYDOCK_HOST: "127.0.0.1",
    DRYDOCK_TRACKER: "fixture",
    DRYDOCK_SESSIONS_DIR: `${VERIFY}/sessions-${port}/`,
    DRYDOCK_STATE_FILE: `${VERIFY}/state-${port}.json`,
    DRYDOCK_AUTH_KEY_FILE: `${VERIFY}/auth-key-${port}`,
    DRYDOCK_ACCESS_TOKENS_FILE: tokenFile(port),
    DRYDOCK_LOG_FILE: LOG,
    DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
    DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
    DRYDOCK_SCROLLBACK_BYTES: String(RING_BYTES),
    ...extra,
  };
}
export const tokenFile = (port: number): string => `${VERIFY}/tokens/access-${port}.json`;

const up = (port: number): Promise<boolean> =>
  fetch(`http://127.0.0.1:${port}/healthz`).then(
    () => true,
    () => false,
  );

export async function start(root: string, port: number, extra: Record<string, string>) {
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  if (await up(port)) throw new Error(`something already answers on :${port}`);
  const child = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(root, "daemon"),
    env: env(port, extra),
    stdio: ["ignore", "ignore", "ignore"],
  });
  daemons.add(child);
  for (let i = 0; i < 150; i++) {
    if (await up(port)) return child;
    if (child.exitCode !== null) break;
    await sleep(200);
  }
  throw new Error(`daemon on :${port} never came up — see ${LOG}`);
}

export async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await gone;
  }
  daemons.delete(child);
}

/** Supervisors are detached; match this run's dir AND the node exe. */
export function reap(): void {
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (!fs.readlinkSync(`/proc/${pid}/exe`).includes("node")) continue;
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (argv.includes("supervisor/main") && argv.includes(VERIFY)) process.kill(Number(pid), "SIGKILL");
    } catch {
      /* gone, or not ours to read */
    }
  }
}

/** The host script, as a person would run it. */
export function script(port: number, args: string[], extra: Record<string, string> = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawnChild(
      "node",
      ["--import", "tsx", path.join(REPO, "scripts/access-token.mts"), ...args],
      { cwd: path.join(REPO, "daemon"), env: env(port, extra) },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

export async function issue(port: number, name: string, ...options: string[]): Promise<string> {
  const { code, out, err } = await script(port, ["issue", name, ...options]);
  if (code !== 0) throw new Error(`could not issue: ${err}`);
  issued.push(out.trim());
  return out.trim();
}

// --- client -----------------------------------------------------------------

export type Headers = Record<string, string>;
export const bearer = (token?: string): Headers => (token ? { Authorization: `Bearer ${token}` } : {});

export async function until<T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  ms = 5_000,
): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn();
    if (got) return got;
    if (Date.now() > end) return undefined;
    await sleep(25);
  }
}

export interface Terminal {
  ws: Ws;
  frames: Record<string, unknown>[];
  /** Every byte received, as text. */
  raw: () => string;
  /** Bytes of live output received so far. */
  bytes: () => number;
  open: () => boolean;
  closed: () => number | undefined;
  refused: () => string | undefined;
}

export class Client {
  constructor(
    readonly port: number,
    /** The owner's token; undefined where auth is off and there is none. */
    readonly owner: string | undefined,
  ) {}

  async call(method: string, url: string, token?: string, body?: unknown, headers: Headers = {}, ms = 10_000) {
    const res = await fetch(`http://127.0.0.1:${this.port}${url}`, {
      method,
      headers: { "Content-Type": "application/json", ...bearer(token), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Only a route that streams is still open by then, and its status is in.
      signal: AbortSignal.timeout(ms),
    });
    const raw = res.headers.get("content-type")?.includes("event-stream")
      ? (await res.body?.cancel(), "")
      : await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* not JSON */
    }
    return { status: res.status, raw, json };
  }

  async spawn(body: Record<string, unknown>, token = this.owner): Promise<string> {
    const res = await this.call("POST", "/api/sessions", token, { command: "claude", cwd: CWD, ...body });
    const id = (res.json as unknown as SpawnResponse).session?.id;
    if (!id) throw new Error(`spawn failed: ${res.status} ${res.raw}`);
    return id;
  }

  async list(token = this.owner): Promise<SessionInfo[]> {
    const res = await this.call("GET", "/api/sessions", token);
    return (res.json as unknown as SessionsResponse).sessions ?? [];
  }

  async info(id: string): Promise<SessionInfo | undefined> {
    return (await this.list()).find((s) => s.id === id);
  }

  /** A session's hook key, off its index entry; what a spawned CLI would send. */
  hookHeaders(id: string): Headers {
    const meta = JSON.parse(
      fs.readFileSync(`${VERIFY}/sessions-${this.port}/${id}.json`, "utf8"),
    ) as { env: Record<string, string> };
    const key = meta.env.DRYDOCK_SESSION_KEY;
    return { "X-Drydock-Session": id, ...(key ? { "X-Drydock-Key": key } : {}) };
  }

  /** Raise a gate and leave it open. Resolves with the CLI's answer, some day. */
  gate(id: string, tool: string, input: unknown): Promise<unknown> {
    const body = {
      hook_event_name: "PreToolUse",
      permission_mode: "default",
      tool_name: tool,
      tool_input: input,
      tool_use_id: `toolu_${crypto.randomUUID()}`,
    };
    return fetch(`http://127.0.0.1:${this.port}/hook/pretooluse`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.hookHeaders(id) },
      body: JSON.stringify(body),
    }).then(
      (r) => r.text(),
      () => undefined,
    );
  }

  /** The stream, by header; a browser's way in is auth.mts's business. */
  async events(token?: string) {
    const seen: Record<string, unknown>[] = [];
    let raw = "";
    let ended = false;
    const req = http.get(
      { host: "127.0.0.1", port: this.port, path: "/api/events", headers: bearer(token) },
      (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          raw += chunk;
          buf += chunk;
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const frame of frames) {
            if (frame.startsWith("data: ")) seen.push(JSON.parse(frame.slice(6)) as Record<string, unknown>);
          }
        });
        res.on("close", () => (ended = true));
        res.on("error", () => (ended = true));
      },
    );
    req.on("error", () => (ended = true));
    // The daemon takes a user's stream token there, but a bearer works as well.
    await until(() => seen.length > 0 || ended);
    return {
      seen,
      raw: () => raw,
      ended: () => ended,
      of: (type: string) => seen.filter((e) => e.type === type),
      close: () => req.destroy(),
    };
  }

  async attach(id: string, token?: string, query = "", paused = false): Promise<Terminal> {
    const ws = new WebSocketClient(
      `ws://127.0.0.1:${this.port}/api/sessions/${id}/attach${query}`,
      { headers: bearer(token), perMessageDeflate: false },
    );
    const frames: Record<string, unknown>[] = [];
    const text: string[] = [];
    let bytes = 0;
    let opened = false;
    let code: number | undefined;
    let refused: string | undefined;
    ws.on("message", (data) => {
      const raw = data.toString("utf8");
      const frame = JSON.parse(raw) as Record<string, unknown>;
      frames.push(frame);
      if (frame.type === "data") bytes += (frame.data as string).length;
      text.push(raw);
    });
    ws.on("open", () => {
      opened = true;
      if (paused) ws.pause();
    });
    ws.on("close", (c) => (code = c));
    ws.on("error", () => {});
    ws.on("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => (refused = `${res.statusCode} ${body}`));
    });
    await until(() => opened || refused !== undefined || code !== undefined);
    if (opened && !paused) await until(() => frames.some((f) => f.type === "status"));
    return {
      ws,
      frames,
      raw: () => text.join("\n"),
      bytes: () => bytes,
      open: () => opened && ws.readyState === 1,
      closed: () => code,
      refused: () => refused,
    };
  }
}

export const outputOf = (t: Terminal): string =>
  t.frames
    .filter((f) => f.type === "data" || f.type === "replay")
    .map((f) => f.data as string)
    .join("");

export const daemonLog = (): string => fs.readFileSync(LOG, "utf8");

// --- the route list, out of server.ts ---------------------------------------

export interface Route {
  path: string;
  /** What the source compared, for the message. */
  source: string;
}

export function routesOf(root: string): { routes: Route[]; unknown: string[] } {
  const routes = new Map<string, Route>();
  const unknown: string[] = [];
  const lines = fs.readFileSync(path.join(root, "daemon/src/server.ts"), "utf8").split("\n");
  for (const [i, line] of lines.entries()) {
    const code = line.replace(/^\s*(\/\/|\*|\/\*).*$/, "");
    const mentions = code.match(/\bpathname\b/g)?.length ?? 0;
    if (mentions === 0) continue;
    let understood = 0;
    for (const m of code.matchAll(/\bpathname === "([^"]+)"/g)) {
      understood++;
      routes.set(m[1], { path: m[1], source: m[0] });
    }
    // Parameters become {id}; a pattern using anything else is not understood.
    for (const m of code.matchAll(/\bpathname\.match\(\/\^(.+?)\$\/\)/g)) {
      const plain = m[1].replaceAll("([^/]+)", "{id}").replaceAll("\\/", "/");
      if (!/^[\w/{}.-]+$/.test(plain)) continue;
      understood++;
      routes.set(plain, { path: plain, source: m[0] });
    }
    // Not routes: taking the path apart, routing hooks round the user gate, and
    // the line logged for a socket on the wrong path.
    if (/const \{ pathname \} = url;/.test(code)) understood++;
    if (/!pathname\.startsWith\("\/hook\/"\)/.test(code)) understood++;
    if (/^\s*path: url\.pathname,$/.test(code)) understood++;
    if (understood !== mentions) unknown.push(`${i + 1}: ${line.trim()}`);
  }
  return { routes: [...routes.values()], unknown };
}

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
/** A daemon in this posture, its owner signed in, checked to BE that posture. */
export async function open(mode: Mode, port: number) {
  inRun(mode.label);
  console.log(`\n=== ${mode.label} ===`);
  const extra: Record<string, string> = {
    ...(mode.auth === "off" ? {} : { DRYDOCK_AUTH_PASSWORD: PASSWORD }),
    ...(mode.auth === "multi" ? { DRYDOCK_MULTI_USER: "1" } : {}),
    ...(mode.db ? { DRYDOCK_DATABASE_URL: await freshDatabase() } : {}),
  };
  const daemon = await start(ROOT, port, extra);
  const login = async (name: string): Promise<string | undefined> => {
    if (mode.auth === "off") return undefined;
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, password: PASSWORD }),
    });
    return ((await res.json()) as { token: string }).token;
  };
  const c = new Client(port, await login("owner"));
  const posture = (await c.call("GET", "/api/auth/info")).json;
  const store = ((await c.call("GET", "/healthz")).json.store as { kind?: string })?.kind;
  if (posture.mode !== mode.auth || (store === "postgres") !== mode.db) {
    throw new Error(`rig not usable: wanted ${mode.label}, got ${String(posture.mode)}/${store}`);
  }
  return { daemon, c, login };
}

/** The id of the one gate open on a session, as the owner's stream gives it. */
export async function openGate(c: Client, id: string): Promise<string | undefined> {
  const stream = await c.events(c.owner);
  const gates = (stream.of("gate-snapshot")[0]?.gates ?? []) as {
    sessionId: string;
    gate: { requestId: string };
  }[];
  stream.close();
  return gates.find((g) => g.sessionId === id)?.gate.requestId;
}

/** Everything a refused request might have changed. */
export async function state(c: Client): Promise<string> {
  const sessions = (await c.list()).map((s) => [
    s.id, s.status, s.cols, s.rows, s.pendingPermissions, s.autonomous, s.activity, s.permissionMode,
  ]);
  const workspace = await c.call("GET", "/api/workspace", c.owner);
  const transcripts = await Promise.all(
    sessions.map((s) => c.call("GET", `/api/sessions/${String(s[0])}/transcript`, c.owner)),
  );
  return JSON.stringify([sessions, workspace.raw, transcripts.map((t) => t.raw)]);
}

export const MODES: Mode[] = [
  { label: "off", auth: "off", db: false },
  { label: "single", auth: "single", db: false },
  { label: "off-pg", auth: "off", db: true },
  { label: "single-pg", auth: "single", db: true },
  { label: "multi-pg", auth: "multi", db: true },
];

