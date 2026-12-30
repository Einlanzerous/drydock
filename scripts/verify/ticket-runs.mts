// DRY-139: a start token starts one run on one ticket and looks it up, and does
// nothing else; a repeated, lost or interrupted request never puts two agents on
// one ticket.
//
// RIG — nothing to start by hand, Linux only, no real CLI or tracker. The code
// under test signals processes, so run it in a container, where `/proc` holds
// only what the harness started (the README has the command):
//   (cd daemon && node --import tsx ../scripts/verify/ticket-runs.mts)
// Daemon on :4500 (PORT), a second one and a stand-in Switchyard on the two
// ports after it. The accounts posture needs a Postgres it may create databases
// in (DRY106_DATABASE_URL); without one those checks are SKIPPED, and said so.
// About five minutes.
//
// The stand-in `claude` behaves as the file `agent-mode` says: it waits for the
// prompt the daemon types, then runs the hook command from the `--settings` file
// it was given, as the CLI would. It records its own pid, which is how the
// harness looks for what a run left behind. Git is real: a bare `origin` per
// repo, reached through a stand-in `ssh` that waits while `hold-fetch` exists.
// HOME is a scratch directory, so no daemon of this host's is read.
//
// The request and response shapes are the files in ticket-runs-examples/.
// ONLY=a,b runs those sections only. HOW TO MAKE IT FAIL (CLAUDE.md trap 5):
// DAEMON_ROOT=<an unpatched checkout>. The README lists the measured counts.
import { type ChildProcess, execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as path from "node:path";
import {
  check,
  Client,
  daemons,
  DATABASE_URL,
  freshDatabase,
  inRun,
  issue,
  METHODS,
  ONLY,
  PASSWORD,
  PORT as BASE,
  REPO,
  reap,
  ROOT,
  routesOf,
  script,
  skip,
  sleep,
  start,
  stop,
  tally,
  until,
  VERIFY,
} from "./access-rig.mjs";

const PORT = process.env.PORT ? BASE : 4500;
const OTHER_PORT = PORT + 1;
const TRACKER_PORT = PORT + 2;
const CONFIRM_MS = 4000;

const RAN = `${VERIFY}/ran`;
const ORIGINS = `${VERIFY}/origins`;
const REPOS = `${VERIFY}/repos`;
const WORKTREES = `${VERIFY}/worktrees`;
const HOME = `${VERIFY}/home`;
const SESSIONS = `${VERIFY}/sessions-${PORT}`;
const RECORDS = `${SESSIONS}/ticket-runs`;
const HOLD_FETCH = `${VERIFY}/hold-fetch`;
const HOLD_CHECKOUT = `${VERIFY}/hold-checkout`;
const HOLD_LISTEN = `${VERIFY}/hold-listen`;
const NOKILL = `${VERIFY}/nokill`;
const LINGER = `${VERIFY}/linger`;
const SHORT_CHECKOUT = `${VERIFY}/short-checkout`;
const BLIND = `${VERIFY}/blind`;
const AGENT_MODE = `${VERIFY}/agent-mode`;
for (const dir of [RAN, ORIGINS, REPOS, HOME]) fs.mkdirSync(dir, { recursive: true });

const touch = (file: string): void => fs.writeFileSync(file, "");
const drop = (file: string): void => fs.rmSync(file, { force: true });
const agentMode = (mode: string): void => fs.writeFileSync(AGENT_MODE, mode);

// --- stand-ins --------------------------------------------------------------

fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/usr/bin/env node
const fs = require("fs"), cp = require("child_process");
const id = process.env.DRYDOCK_SESSION_ID;
const args = process.argv.slice(2);
let mode = "confirm";
try { mode = fs.readFileSync(${JSON.stringify(AGENT_MODE)}, "utf8"); } catch {}
const note = (name, text) => fs.writeFileSync(${JSON.stringify(RAN)} + "/" + id + name, text);
note(".json", JSON.stringify({ pid: process.pid, args, cwd: process.cwd() }));
if (mode === "exit") { console.log("Invalid API key - please run /login"); process.exit(1); }
if (mode === "deaf") for (const s of ["SIGHUP", "SIGTERM", "SIGINT"]) process.on(s, () => {});
const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
const hook = (event, extra) => {
  const command = settings.hooks[event]?.[0]?.hooks[0].command;
  if (!command) return Promise.resolve(note(".nohook", event));
  const child = cp.spawn("sh", ["-c", command], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: "cli-" + id, ...extra }));
  return new Promise((r) => child.on("close", () => r(note(".answer", out))));
};
let typed = "", done = false;
let sessionStarted;
const started = new Promise((r) => (sessionStarted = r));
if (mode === "slowstart") setTimeout(() => hook("SessionStart", {}).then(sessionStarted), 2500);
process.stdin.setRawMode(true);
process.stdin.on("data", (d) => {
  typed += d;
  if (done || !typed.includes("\\r")) return;
  done = true;
  note(".prompt", typed);
  const submit = (permission_mode) => hook("UserPromptSubmit", { permission_mode, prompt: typed });
  if (mode === "confirm") submit("auto");
  if (mode === "slow") setTimeout(() => submit("auto"), 2000);
  if (mode === "manual") submit("default");
  // The report is lost, and the next thing heard names the wrong mode.
  if (mode === "manual-tool") hook("PreToolUse", { permission_mode: "default", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1" });
  if (mode === "manual-turn") hook("Stop", { permission_mode: "default" });
  // As the CLI does: what was typed waits for the session-start hook.
  if (mode === "slowstart") started.then(() => submit("auto"));
  if (mode === "nomode") submit(undefined);
  if (mode === "tool") hook("PreToolUse", { permission_mode: "auto", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1" });
  if (mode === "turn") hook("Stop", { permission_mode: "auto" });
});
console.log("ready");
setInterval(() => {}, 1000);
`,
  { mode: 0o755 },
);
// The command is ssh's last argument; run it here, once the hold is gone.
fs.writeFileSync(
  `${VERIFY}/bin/fake-ssh`,
  `#!/bin/sh
for a; do last=$a; done
[ -e ${LINGER} ] && setsid sleep 45 </dev/null >/dev/null &
while [ -e ${HOLD_FETCH} ]; do sleep 0.05; done
exec sh -c "$last"
`,
  { mode: 0o755 },
);
// Loaded into the daemon and, through NODE_OPTIONS, its supervisors.
fs.writeFileSync(
  `${VERIFY}/preload.mjs`,
  `import fs from "node:fs";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[1]?.includes("supervisor/main")) {
  const { listen } = net.Server.prototype;
  net.Server.prototype.listen = function (...args) {
    const go = () => fs.existsSync(${JSON.stringify(HOLD_LISTEN)}) ? setTimeout(go, 20) : listen.apply(this, args);
    go();
    return this;
  };
} else {
  // The checkout's deadline is five minutes; nothing else waits exactly that.
  const later = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) =>
    later(fn, ms === 5 * 60 * 1000 && fs.existsSync(${JSON.stringify(SHORT_CHECKOUT)}) ? 3000 : ms, ...rest);
  // A look at the process table that throws, as when out of descriptors.
  const readdir = fs.readdirSync;
  fs.readdirSync = (dir, ...rest) => {
    if (dir === "/proc" && fs.existsSync(${JSON.stringify(BLIND)})) {
      throw Object.assign(new Error("scandir EMFILE"), { code: "EMFILE" });
    }
    return readdir(dir, ...rest);
  };
  syncBuiltinESMExports();
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    if ((signal === "SIGTERM" || signal === "SIGKILL") && fs.existsSync(${JSON.stringify(NOKILL)})) {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    }
    return kill(pid, signal);
  };
}
`,
);

interface StubTicket {
  repo: string;
  mode: string | null | undefined;
  category: string;
}
const tickets = new Map<string, StubTicket>();
const runs = new Map<string, Record<string, unknown>>();
const ME = crypto.randomUUID();
let trackerMode: "up" | "down" | "hang" = "up";
const hung: http.ServerResponse[] = [];
const ticketId = (key: string): string => {
  const h = crypto.createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const tracker = http.createServer((req, res) => {
  const url = new URL(req.url!, "http://stub");
  const reply = (status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "POST") return void req.resume().on("end", () => reply(200, {}));
  if (trackerMode === "hang") return void hung.push(res);
  if (trackerMode === "down") return reply(500, { error: "down" });
  if (url.pathname === "/v1/users/me") return reply(200, { id: ME });
  const run = url.pathname.match(/^\/v1\/runs\/([^/]+)$/);
  if (run) return runs.has(run[1]) ? reply(200, runs.get(run[1])) : reply(404, { error: "no such run" });
  const one = url.pathname.match(/^\/v1\/tickets\/([^/]+)$/);
  const t = one && tickets.get(one[1]);
  if (!one || !t) return reply(404, { error: "no such ticket" });
  reply(200, {
    id: ticketId(one[1]),
    key: one[1],
    title: `ticket ${one[1]}`,
    status: { category: t.category },
    review_mode: t.mode,
    project: { key: one[1].split("-")[0], repo_url: `https://example.invalid/x/${t.repo}` },
    description: "body",
    comments: [],
  });
});
await new Promise<void>((r) => tracker.listen(TRACKER_PORT, "127.0.0.1", r));

// --- git --------------------------------------------------------------------

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** A bare origin and the host's clone of it, on a branch of its own and behind. */
function makeRepo(name: string): { dir: string; origin: string } {
  const origin = `${ORIGINS}/${name}.git`;
  const work = `${ORIGINS}/${name}.work`;
  const dir = `${REPOS}/${name}`;
  fs.mkdirSync(work);
  git(work, "init", "-q");
  fs.writeFileSync(`${work}/.gitignore`, "ignored\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "one");
  git(ORIGINS, "clone", "-q", "--bare", work, origin);
  git(ORIGINS, "clone", "-q", origin, dir);
  git(dir, "checkout", "-qb", "humans-own");
  git(dir, "remote", "set-url", "origin", `ssh://stand-in${origin}`);
  git(work, "remote", "add", "origin", origin);
  advance(name);
  return { dir, origin };
}
/** A new commit on origin's main that no clone has fetched. */
function advance(name: string): string {
  const work = `${ORIGINS}/${name}.work`;
  git(work, "commit", "-qm", "more", "--allow-empty");
  git(work, "push", "-q", "origin", "main");
  return git(work, "rev-parse", "HEAD");
}
const originHead = (name: string): string => git(`${ORIGINS}/${name}.git`, "rev-parse", "main");
const head = (dir: string): string => git(dir, "rev-parse", "HEAD");
const app = makeRepo("app");
const worktreeOf = (key: string, repo = "app"): string => `${WORKTREES}/${repo}-${key}`;

let nextTicket = 0;
function ticket(over: Partial<StubTicket> = {}): string {
  const key = `DRY-${++nextTicket}`;
  tickets.set(key, { repo: "app", mode: "evidence", category: "in_progress", ...over });
  return key;
}
function claim(runId: string, key: string, over: Record<string, unknown> = {}): void {
  runs.set(runId, { id: runId, ticket_id: ticketId(key), agent_id: ME, session_ref: null, ended_at: null, ...over });
}

// --- what a run has running ---------------------------------------------------

const file = (p: string): string => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
};
const ran = (): string[] => fs.readdirSync(RAN).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
const agentOf = (id: string): { pid: number; args: string[]; cwd: string } | undefined => {
  try {
    return JSON.parse(fs.readFileSync(`${RAN}/${id}.json`, "utf8"));
  } catch {
    return undefined;
  }
};
const argvOf = (pid: number | string): string => file(`/proc/${pid}/cmdline`);
/** This run's supervisor of a session: our scratch dir AND that id in its argv. */
const supervisorsOf = (id: string): number[] =>
  fs
    .readdirSync("/proc")
    .filter((p) => /^\d+$/.test(p))
    .filter((p) => {
      const argv = argvOf(p);
      return argv.includes("supervisor/main") && argv.includes(`${VERIFY}/`) && argv.includes(`${id}.json`);
    })
    .map(Number);
/** The supervisor, and the stand-in agent by the pid it wrote down. */
function processesOf(id: string): number[] {
  const agent = agentOf(id)?.pid;
  const alive = agent !== undefined && argvOf(agent).includes(`${VERIFY}/bin/claude`);
  return [...supervisorsOf(id), ...(alive ? [agent] : [])];
}
/** Only ever what this harness's own daemons started. */
function endStandIns(): void {
  for (const pid of [...ran().flatMap(processesOf), ...lingerers()]) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

/**
 * What the LINGER stand-ins left working in the scratch directory. No session
 * id leads to them, and they outlive the run by most of their 45s (DRY-146).
 */
function lingerers(): number[] {
  return fs
    .readdirSync("/proc")
    .filter((p) => {
      try {
        return /^\d+$/.test(p) && fs.readlinkSync(`/proc/${p}/cwd`).startsWith(`${VERIFY}/`);
      } catch {
        return false;
      }
    })
    .map(Number);
}

// --- the daemon ---------------------------------------------------------------

interface Posture {
  auth: "off" | "single" | "multi";
  db?: boolean;
}
const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  HOME,
  NODE_OPTIONS: `--import ${VERIFY}/preload.mjs`,
  GIT_SSH: `${VERIFY}/bin/fake-ssh`,
  GIT_SSH_VARIANT: "ssh",
  DRYDOCK_TRACKER: "switchyard",
  DRYDOCK_SWITCHYARD_URL: `http://127.0.0.1:${TRACKER_PORT}`,
  DRYDOCK_SWITCHYARD_TOKEN: "stand-in",
  DRYDOCK_REPOS_ROOT: REPOS,
  DRYDOCK_TICKET_RUN_CONFIRM_MS: String(CONFIRM_MS),
  DRYDOCK_TICKET_RUNS_MAX: "0",
  DRYDOCK_SPAWN_READY_MS: "3000",
  // Nothing here is about the reaper, and its boot sweep removes an earlier
  // section's finished worktree while a check is comparing the list before and
  // after a refusal (DRY-146, seen on a CI runner).
  DRYDOCK_WORKTREE_REAP_MS: "0",
  ...extra,
});

interface Rig {
  daemon: ChildProcess;
  c: Client;
  token: string;
  posture: Posture;
  extra: Record<string, string>;
}
let holders = 0;
let readers = 0;
/** A token of its own for a new daemon; an unpatched build cannot issue one. */
async function startToken(full: Record<string, string>): Promise<string> {
  await script(PORT, ["list"], full);
  return issue(PORT, `sy-${++holders}`, "--audience", "start").catch(() => `ddstart_${"x".repeat(43)}`);
}
/** This daemon's environment is kept, so that a restart is the same daemon. */
async function boot(posture: Posture, extra: Record<string, string> = {}, token?: string): Promise<Rig> {
  const full = env({
    ...(posture.auth === "off" ? {} : { DRYDOCK_AUTH_PASSWORD: PASSWORD }),
    ...(posture.auth === "multi" ? { DRYDOCK_MULTI_USER: "1" } : {}),
    ...(posture.db && !extra.DRYDOCK_DATABASE_URL ? { DRYDOCK_DATABASE_URL: await freshDatabase() } : {}),
    ...extra,
  });
  token ??= await startToken(full);
  const daemon = await start(ROOT, PORT, full);
  let session: string | undefined;
  if (posture.auth !== "off") {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "owner", password: PASSWORD }),
    });
    session = ((await res.json()) as { token: string }).token;
  }
  return { daemon, c: new Client(PORT, session), token, posture, extra: full };
}
/** Killed outright, as a crash would, then brought back. */
async function crash(rig: Rig): Promise<Rig> {
  const gone = new Promise((r) => rig.daemon.once("exit", r));
  rig.daemon.kill("SIGKILL");
  await gone;
  daemons.delete(rig.daemon);
  return boot(rig.posture, rig.extra, rig.token);
}

// --- the client of the start token --------------------------------------------

interface Answer {
  status: number;
  json: Record<string, unknown>;
  raw: string;
}
const soon = (s = 120): string => new Date(Date.now() + s * 1000).toISOString();
const post = (rig: Rig, body: unknown, token = rig.token): Promise<Answer> =>
  rig.c.call("POST", "/api/ticket-runs", token, body, {}, 40_000);
const lookUp = (rig: Rig, id: string, token = rig.token): Promise<Answer> =>
  rig.c.call("GET", `/api/ticket-runs/${id}`, token);
const preview = (rig: Rig, key: string, token = rig.token): Promise<Answer> =>
  rig.c.call("GET", `/api/ticket-runs/preview?ticket=${key}`, token);
/** A claimed run on a ticket, not yet sent. */
function prepared(key: string, over: Record<string, unknown> = {}) {
  const run_id = crypto.randomUUID();
  claim(run_id, key, over);
  return { ticket: key, run_id, not_after: soon() };
}
const begin = (rig: Rig, key: string): Promise<Answer> => post(rig, prepared(key));
const record = (id: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(fs.readFileSync(`${RECORDS}/${id}.json`, "utf8"));
  } catch {
    return undefined;
  }
};
const sessionOf = (id: string): string => String(record(id)?.session_id ?? "");
const records = (): number => {
  try {
    return fs.readdirSync(RECORDS).length;
  } catch {
    return 0;
  }
};
/** The look-up once it has stopped saying `starting`. */
async function settled(rig: Rig, id: string, ms = 30_000): Promise<Answer> {
  let last: Answer = { status: 0, json: {}, raw: "" };
  await until(async () => {
    last = await lookUp(rig, id);
    return last.json.state !== "starting";
  }, ms);
  return last;
}
const kill = (rig: Rig, session: unknown): Promise<Answer> =>
  rig.c.call("POST", `/api/sessions/${String(session)}/kill`, rig.c.owner);
const takeOver = (rig: Rig, session: string): Promise<Answer> =>
  rig.c.call("POST", `/api/sessions/${session}/autonomy`, rig.c.owner, { autonomous: false });

// --- the examples -------------------------------------------------------------

const EXAMPLES = path.join(REPO, "scripts/verify/ticket-runs-examples");
const unused = new Set(fs.readdirSync(EXAMPLES).map((f) => f.replace(/\.json$/, "")));
function like(actual: unknown, wanted: unknown): boolean {
  if (wanted === "<string>") return typeof actual === "string" && actual.length > 0;
  if (wanted === "<uuid>") return typeof actual === "string" && /^[0-9a-f-]{36}$/.test(actual);
  if (!wanted || typeof wanted !== "object") return actual === wanted;
  if (!actual || typeof actual !== "object") return false;
  const keys = Object.keys(wanted as object);
  return (
    keys.length === Object.keys(actual).length &&
    keys.every((k) => like((actual as Record<string, unknown>)[k], (wanted as Record<string, unknown>)[k]))
  );
}
/** `key` stands in for the example's DRY-7. */
function example(name: string, got: Answer, key: string): void {
  const { response } = JSON.parse(file(`${EXAMPLES}/${name}.json`).replaceAll("DRY-7", key)) as {
    response: { status: number; body: unknown };
  };
  unused.delete(name);
  check(
    `answers as examples/${name}.json`,
    got.status === response.status && like(got.json, response.body),
    `${got.status} ${got.raw.slice(0, 200)}`,
  );
}

const refusedWith = (got: Answer, code: string): boolean => got.json.state === "refused" && got.json.code === code;
const code = (got: Answer): string | undefined => (got.json.refusal as { code?: string } | null)?.code;
const show = (got: Answer): string => `${got.status} ${got.raw.slice(0, 160)}`;

// --- sections -----------------------------------------------------------------

async function section(
  name: string,
  posture: Posture,
  body: (rig: Rig) => Promise<void>,
  extra: Record<string, string> = {},
): Promise<void> {
  if (ONLY && !ONLY.includes(name)) return;
  inRun(name);
  console.log(`\n=== ${name} ===`);
  agentMode("confirm");
  try {
    await body(await boot(posture, extra));
  } catch (err) {
    check("the section ran to its end", false, String(err).slice(0, 300));
  } finally {
    for (const f of [HOLD_FETCH, HOLD_CHECKOUT, HOLD_LISTEN, NOKILL, LINGER, SHORT_CHECKOUT, BLIND]) drop(f);
    trackerMode = "up";
    for (const res of hung.splice(0)) res.destroy();
    for (const d of [...daemons]) await stop(d);
    reap();
    endStandIns();
    fs.rmSync(SESSIONS, { recursive: true, force: true });
  }
}

function upgrade(p: string, token: string): Promise<number> {
  return new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port: PORT,
      path: p,
      headers: {
        Authorization: `Bearer ${token}`,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
      },
    });
    req.on("response", (res) => resolve(res.statusCode!));
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("error", () => resolve(0));
    req.end();
  });
}

/** Every posture's scope check: the start token, and everybody else. */
async function scope(rig: Rig): Promise<void> {
  const { c, token, posture } = rig;
  const { routes, unknown } = routesOf(ROOT);
  check("every mention of pathname in server.ts is understood", unknown.length === 0, unknown.join(" | "));
  check(
    "the route list holds the three start routes",
    ["/api/ticket-runs", "/api/ticket-runs/preview", "/api/ticket-runs/{id}"].every((p) => routes.some((r) => r.path === p)),
  );
  const id = await c.spawn({ ticket: "DRY-900", command: "shell" });
  const open = new Set(["/healthz", "/readyz"]);
  const allowed = (method: string, p: string): boolean =>
    (p === "/api/ticket-runs" && method === "POST") ||
    ((p === "/api/ticket-runs/preview" || p === "/api/ticket-runs/{id}") && method === "GET") ||
    open.has(p) ||
    (p === "/api/auth/info" && method === "GET") ||
    method === "OPTIONS";
  const through: string[] = [];
  let tried = 0;
  for (const r of routes) {
    for (const method of METHODS) {
      if (allowed(method, r.path)) continue;
      tried++;
      const got = await c.call(method, r.path.replace("{id}", id), token);
      if (got.status !== 403) through.push(`${method} ${r.path} ${got.status}`);
    }
  }
  check(
    `the start token is refused on every other route and method (${tried})`,
    routes.length > 25 && through.length === 0,
    through.slice(0, 8).join(", "),
  );
  for (const p of [`/api/sessions/${id}/attach`, "/api/sessions/nope/attach", "/api/events", "/api/ticket-runs", "/"]) {
    const got = await upgrade(p, token);
    check(`the start token cannot open a socket on ${p.replace(id, "{id}")}`, got === 403, String(got));
  }
  const key = ticket();
  const body = prepared(key);
  const read = await issue(PORT, `watcher-${++readers}`, "--audience", "read");
  const answer = await issue(PORT, `answerer-${++readers}`, "--audience", "answer");
  const unfiled = `ddstart_${crypto.randomBytes(32).toString("base64url")}`;
  const others: Array<[string, string | undefined, number]> = [
    ["a read token", read, 403],
    ["an answer token", answer, 403],
    ["a signed-in person", c.owner, 403],
    ["nobody", undefined, posture.auth === "off" ? 403 : 401],
    ["a start token not on file", unfiled, 401],
  ];
  for (const [who, t, status] of others) {
    if (who === "a signed-in person" && !t) continue;
    const got = [
      await c.call("POST", "/api/ticket-runs", t, body),
      await c.call("GET", `/api/ticket-runs/${body.run_id}`, t),
      await c.call("GET", `/api/ticket-runs/preview?ticket=${key}`, t),
    ].map((r) => r.status);
    check(`${who} is refused on the three (${status})`, got.every((s) => s === status), got.join(","));
  }
  const inUrl = await c.call("GET", `/api/ticket-runs/preview?ticket=${key}&token=${token}`, token);
  check("a start token in the URL is refused", inUrl.status === 401, show(inUrl));
  check("none of that recorded a run", records() === 0, String(records()));
  const mine = await preview(rig, key);
  check("the token's holder can use them", mine.status === 200, show(mine));
  await script(PORT, ["revoke", `sy-${holders}`, "--audience", "start"], rig.extra);
  const after = await preview(rig, key);
  check("revoked, it is refused without a restart", after.status === 401, show(after));
  await kill(rig, id);
}

/** The ordinary path, in whatever posture this is. */
async function happy(rig: Rig): Promise<void> {
  const { c } = rig;
  const key = ticket();
  const before = await preview(rig, key);
  example("preview-ok", before, key);
  const body = prepared(key);
  example("look-up-none", await lookUp(rig, body.run_id), key);
  const got = await post(rig, body);
  example("start-started", got, key);
  const id = String(got.json.session_id);
  check("the session id is the one written down", id === sessionOf(body.run_id));
  example("look-up-started", await lookUp(rig, body.run_id), key);
  const info = await c.info(id);
  check(
    "an unattended claude run on the ticket, in its worktree",
    info?.command === "claude" &&
      info.ticket === key &&
      info.autonomous === true &&
      info.origin === "agent" &&
      info.worktree === worktreeOf(key) &&
      info.permissionMode === "auto",
    JSON.stringify(info)?.slice(0, 300),
  );
  const agent = agentOf(id);
  const args = agent?.args ?? [];
  check("started with --permission-mode auto", args[args.indexOf("--permission-mode") + 1] === "auto", args.join(" "));
  check("and with no argument of anybody's choosing", args.length === 4, args.join(" "));
  check("in the ticket's worktree", agent?.cwd === fs.realpathSync(worktreeOf(key)), agent?.cwd);
  check("on the ticket's branch", git(worktreeOf(key), "branch", "--show-current") === `agent/${key}`);
  check("cut from origin's default branch as of now", head(worktreeOf(key)) === originHead("app"));
  check(
    "the host's checkout is left on its own branch",
    git(app.dir, "branch", "--show-current") === "humans-own" && head(app.dir) !== originHead("app"),
  );
  const mode = fs.statSync(`${RECORDS}/${body.run_id}.json`).mode & 0o777;
  const dirMode = fs.statSync(RECORDS).mode & 0o777;
  check("the record is owner-only", mode === 0o600 && dirMode === 0o700, `${mode.toString(8)} ${dirMode.toString(8)}`);
  const log = file(`${VERIFY}/daemon.log`);
  check(
    "the log names the run, ticket, token name and time taken",
    new RegExp(`ticket run settled.*${body.run_id}.*${key}.*consumer.*tookMs`).test(log),
  );
  // The handoff names the mode it ran in (DRY-96).
  await kill(rig, id);
  const handoff = async (): Promise<string> =>
    fs
      .readdirSync(`${VERIFY}/runs`)
      .map((f) => file(`${VERIFY}/runs/${f}`))
      .find((text) => text.includes(`- Session: ${id}`)) ?? "";
  await until(async () => fs.existsSync(`${VERIFY}/runs`) && (await handoff()), 10_000);
  const modes = (await handoff()).split("\n").filter((l) => /^- (Permission mode|Last reported)/.test(l));
  check(
    "its handoff says it ran in auto",
    modes.join() === "- Permission mode: auto (asks only when the CLI or your `ask` rules say so)",
    modes.join(" | "),
  );
  check("the token is not in the log", !log.includes(rig.token));
}

async function refusedForOwner(rig: Rig, what: string): Promise<void> {
  const key = ticket();
  const got = await begin(rig, key);
  check(`${what}: refused`, refusedWith(got, "no_owner"), show(got));
  const p = await preview(rig, key);
  check("and the preview says so", code(p) === "no_owner", show(p));
}

/** The accounts table gone from under a running daemon. */
async function accountsUnreachable(rig: Rig): Promise<void> {
  const { Client: Database } = createRequire(`${ROOT}/daemon/package.json`)("pg") as {
    Client: new (o: { connectionString?: string }) => { connect(): Promise<void>; query(q: string): Promise<unknown>; end(): Promise<void> };
  };
  const db = new Database({ connectionString: rig.extra.DRYDOCK_DATABASE_URL });
  await db.connect();
  await db.query("alter table users rename to users_away");
  await db.end();
  const before = ran().length;
  const got = await begin(rig, ticket());
  check("accounts unreachable: refused as accounts_unavailable", refusedWith(got, "accounts_unavailable") && ran().length === before, show(got));
  const p = await preview(rig, ticket());
  check("and the preview says so", code(p) === "accounts_unavailable", show(p));
}

async function accountsOwned(rig: Rig): Promise<void> {
  const { c } = rig;
  const got = await begin(rig, ticket());
  check("with an owner set the run starts", got.status === 201, show(got));
  const id = String(got.json.session_id);
  const info = await c.info(id);
  check(
    "the session is the owner's, and shared",
    info?.visibility === "public" && info?.ownerName === "owner",
    JSON.stringify(info)?.slice(0, 200),
  );
  const read = await issue(PORT, `watcher-${++readers}`, "--audience", "read");
  const answer = await issue(PORT, `answerer-${++readers}`, "--audience", "answer");
  const list = await c.call("GET", "/api/sessions", read);
  check("a read token can watch it", list.raw.includes(id), show(list));
  const pending = c.gate(id, "Bash", { command: "echo hi" });
  let requestId: string | undefined;
  await until(async () => {
    const stream = await c.events(read);
    const gates = (stream.of("gate-snapshot")[0]?.gates ?? []) as { sessionId: string; gate: { requestId: string } }[];
    stream.close();
    requestId = gates.find((g) => g.sessionId === id)?.gate.requestId;
    return requestId;
  });
  const answered = await c.call("POST", `/api/sessions/${id}/permission`, answer, {
    requestId,
    decision: "allow",
    answeredBy: { id: "1", name: "Somebody" },
  });
  check("an answer token can answer its gate", answered.status === 200, show(answered));
  await pending;
}

await section("scope-off", { auth: "off" }, async (rig) => {
  await scope(rig);
  check("auth off with a start token warns", file(`${VERIFY}/daemon.log`).includes("protect nothing"));
});
await section("scope-single", { auth: "single" }, scope);
await section("happy-off", { auth: "off" }, happy);
await section("happy-single", { auth: "single" }, happy);
if (!DATABASE_URL) skip("every check with a database, accounts included", "set DRY106_DATABASE_URL");
else {
  await section("happy-off-pg", { auth: "off", db: true }, happy);
  await section("happy-single-pg", { auth: "single", db: true }, happy);
  await section("scope-multi", { auth: "multi", db: true }, scope, { DRYDOCK_TICKET_RUN_OWNER: "owner" });
  await section("accounts-none", { auth: "multi", db: true }, (rig) => refusedForOwner(rig, "accounts on, no owner set"));
  await section("accounts-unknown", { auth: "multi", db: true }, (rig) => refusedForOwner(rig, "an owner that names no account"), {
    DRYDOCK_TICKET_RUN_OWNER: "nobody-here",
  });
  await section("accounts-owned", { auth: "multi", db: true }, accountsOwned, { DRYDOCK_TICKET_RUN_OWNER: "owner" });
  await section("accounts-unreachable", { auth: "multi", db: true }, accountsUnreachable, { DRYDOCK_TICKET_RUN_OWNER: "owner" });
}

await section("fields", { auth: "single" }, async (rig) => {
  const key = ticket();
  const good = prepared(key);
  const worktrees = (): number => (fs.existsSync(WORKTREES) ? fs.readdirSync(WORKTREES).length : 0);
  const had = [ran().length, worktrees()];
  for (const extra of ["command", "args", "env", "cwd", "branch", "prompt", "owner", "permissionMode", "autonomous", "visibility", "repo", "anything"]) {
    const got = await post(rig, { ...good, [extra]: "x" });
    check(`an extra "${extra}" is a 400 naming it`, got.status === 400 && String(got.json.error).includes(`"${extra}"`), show(got));
  }
  example("start-unknown-field", await post(rig, { ...good, branch: "main" }), key);
  const bad: Array<[string, unknown, string]> = [
    ["a ticket given as a UUID", { ...good, ticket: ticketId(key) }, "ticket"],
    ["a lower-case key", { ...good, ticket: key.toLowerCase() }, "ticket"],
    ["a key with a path in it", { ...good, ticket: "DRY-1/../x" }, "ticket"],
    ["no ticket", { run_id: good.run_id, not_after: good.not_after }, "ticket"],
    ["no run_id", { ticket: key, not_after: good.not_after }, "run_id"],
    ["a run_id that is no UUID", { ...good, run_id: "../../x" }, "run_id"],
    ["no not_after", { ticket: key, run_id: good.run_id }, "not_after"],
    ["a local time", { ...good, not_after: "2030-01-01T10:00:00" }, "not_after"],
    ["an offset that isn't UTC", { ...good, not_after: "2030-01-01T10:00:00+02:00" }, "not_after"],
    ["30 February", { ...good, not_after: "2027-02-30T10:00:00Z" }, "not_after"],
    ["not_after over an hour ahead", { ...good, not_after: soon(3700) }, "not_after"],
    ["an array", [good], "object"],
  ];
  for (const [what, body, names] of bad) {
    const got = await post(rig, body);
    check(`${what} is a 400 naming it`, got.status === 400 && String(got.json.error).includes(names), show(got));
  }
  const raw = await fetch(`http://127.0.0.1:${PORT}/api/ticket-runs`, {
    method: "POST",
    headers: { Authorization: `Bearer ${rig.token}` },
    body: "{nope",
  });
  check("invalid JSON is a 400", raw.status === 400, String(raw.status));
  const big = await post(rig, { ...good, ticket: "x".repeat(20_000) });
  check("an oversized body is a 413", big.status === 413, show(big));
  const extraQuery = await rig.c.call("GET", `/api/ticket-runs/preview?ticket=${key}&repo=x`, rig.token);
  check("an extra preview parameter is a 400", extraQuery.status === 400, show(extraQuery));
  check("a look-up of no UUID is a 400", (await lookUp(rig, "abc")).status === 400);
  check(
    "and nothing was recorded or started",
    records() === 0 && ran().length === had[0] && worktrees() === had[1],
    `${records()} ${ran().length} ${worktrees()}`,
  );

  // not_after
  const late = { ...prepared(ticket()), not_after: soon(-1) };
  const first = await post(rig, late);
  const second = await post(rig, late);
  example("start-too-late", first, late.ticket);
  check("and a second copy too", refusedWith(second, "too_late"), show(second));
  check("nothing recorded, and the look-up is 404", records() === 0 && (await lookUp(rig, late.run_id)).status === 404);
  const short = { ...prepared(ticket()), not_after: soon(5) };
  const started = await post(rig, short);
  await sleep(Math.max(0, Date.parse(short.not_after) - Date.now() + 200));
  const copy = await post(rig, short);
  check(
    "a late copy of a request already started answers with that session",
    started.status === 201 && copy.status === 200 && copy.json.session_id === started.json.session_id,
    `${show(started)} | ${show(copy)}`,
  );

  // unreadable and unwritable
  const broken = crypto.randomUUID();
  fs.writeFileSync(`${RECORDS}/${broken}.json`, "{half");
  const seen = await lookUp(rig, broken);
  check("a corrupted record is a 500 on look-up", seen.status === 500, show(seen));
  const before = ran().length;
  const again = await post(rig, { ticket: key, run_id: broken, not_after: soon() });
  check("and on start, which starts nothing", again.status === 500 && ran().length === before, show(again));
  fs.chmodSync(RECORDS, 0o500);
  const unwritable = prepared(ticket());
  const refused = await post(rig, unwritable);
  const looked = await lookUp(rig, unwritable.run_id);
  fs.chmodSync(RECORDS, 0o700);
  check("an unwritable record folder is a 503", refused.status === 503, show(refused));
  check("which accepted and started nothing", looked.status === 404 && ran().length === before, show(looked));
});

await section("repeats", { auth: "single" }, async (rig) => {
  const key = ticket();
  const body = prepared(key);
  const before = ran().length;
  touch(HOLD_FETCH);
  const first = post(rig, body);
  const together = post(rig, { ...body, run_id: body.run_id.toUpperCase() });
  await until(() => record(body.run_id));
  await sleep(200);
  const during = await post(rig, body);
  example("start-starting", during, key);
  example("look-up-starting", await lookUp(rig, body.run_id), key);
  drop(HOLD_FETCH);
  const answers = [await first, await together];
  const done = await settled(rig, body.run_id);
  check(
    "two simultaneous copies, one upper-case: one session",
    ran().length === before + 1 && done.json.state === "started" && answers.every((a) => a.status === 201 || a.status === 202),
    `${answers.map(show).join(" | ")} ran ${ran().length - before}`,
  );
  const again = await post(rig, body);
  example("start-repeat", again, key);
  check("with the same session id", again.json.session_id === done.json.session_id && ran().length === before + 1);
  const upper = await post(rig, { ...body, run_id: body.run_id.toUpperCase() });
  check("and upper-cased it is still that run", upper.status === 200 && upper.json.session_id === done.json.session_id, show(upper));
  example("start-other-ticket", await post(rig, { ...body, ticket: ticket() }), key);
  const next = await crash(rig);
  const after = await post(next, body);
  check(
    "after a restart, still one session",
    after.status === 200 && after.json.session_id === done.json.session_id && ran().length === before + 1,
    show(after),
  );

  // Two run ids, one ticket, at once, the fetch slow.
  const shared = ticket();
  touch(HOLD_FETCH);
  const a = prepared(shared);
  const b = prepared(shared);
  const both = [post(next, a), post(next, b)];
  await sleep(1000);
  drop(HOLD_FETCH);
  await Promise.all(both);
  const ends = [await settled(next, a.run_id), await settled(next, b.run_id)];
  check(
    "two runs on one ticket at once: one agent, the other refused as session_live",
    ran().length === before + 2 &&
      ends.filter((e) => e.json.state === "started").length === 1 &&
      ends.some((e) => refusedWith(e, "session_live")),
    `${ends.map(show).join(" | ")} ran ${ran().length - before}`,
  );

  // The second arrives while the first has its worktree half made, which the
  // checks on who is working cannot see: only waiting its turn keeps it out.
  const half = ticket();
  const hook = `${app.dir}/.git/hooks/post-checkout`;
  fs.writeFileSync(hook, `#!/bin/sh\nwhile [ -e ${HOLD_CHECKOUT} ]; do sleep 0.05; done\n`, { mode: 0o755 });
  touch(HOLD_CHECKOUT);
  const earlier = prepared(half);
  const earlierPost = post(next, earlier);
  check("the first is mid-checkout", Boolean(await until(() => fs.existsSync(`${worktreeOf(half)}/.git`))));
  const later = prepared(half);
  const laterPost = post(next, later);
  await sleep(1000);
  drop(HOLD_CHECKOUT);
  await Promise.all([earlierPost, laterPost]);
  const one = await settled(next, earlier.run_id);
  const two = await settled(next, later.run_id);
  fs.rmSync(hook);
  check("a start beside a half-made worktree waits its turn: the first starts", one.json.state === "started", show(one));
  check("and the second is refused as session_live", refusedWith(two, "session_live"), show(two));
});

await section("company", { auth: "single" }, async (rig) => {
  const { c } = rig;
  // A desk session started while the fetch is held.
  let key = ticket();
  touch(HOLD_FETCH);
  const body = prepared(key);
  const pending = post(rig, body);
  await until(() => record(body.run_id));
  await sleep(500);
  const before = ran().length;
  const desk = await c.spawn({ ticket: key, command: "shell", worktree: false });
  drop(HOLD_FETCH);
  let got = await pending;
  example("start-refused", got, key);
  check("only the desk's session is there", ran().length === before && (await c.list()).some((s) => s.id === desk));
  example("preview-refused", await preview(rig, key), key);
  await kill(rig, desk);

  // One in the worktree, under no ticket at all.
  key = ticket();
  git(app.dir, "worktree", "add", "-q", "-b", `agent/${key}`, worktreeOf(key));
  const inside = await c.spawn({ command: "shell", cwd: worktreeOf(key) });
  got = await begin(rig, key);
  check("a session in the ticket's worktree refuses a start", refusedWith(got, "session_live"), show(got));
  await kill(rig, inside);

  // Another daemon's.
  key = ticket();
  git(app.dir, "worktree", "add", "-q", "-b", `agent/${key}`, worktreeOf(key));
  await start(ROOT, OTHER_PORT, env());
  const other = new Client(OTHER_PORT, undefined);
  await other.spawn({ command: "shell", cwd: worktreeOf(key) });
  got = await begin(rig, key);
  check("another daemon's session in the worktree refuses a start", refusedWith(got, "session_live"), show(got));
  for (const s of await other.list()) await other.call("POST", `/api/sessions/${s.id}/kill`);

  // Files a dead daemon left behind.
  key = ticket();
  const dead = `${HOME}/.drydock/sessions-9999`;
  fs.mkdirSync(dead, { recursive: true });
  const ghost = crypto.randomUUID();
  fs.writeFileSync(`${dead}/${ghost}.json`, JSON.stringify({ id: ghost, ticket: key, cwd: worktreeOf(key), worktree: worktreeOf(key) }));
  // Unable to look, it cannot say they are dead.
  touch(BLIND);
  const blind = await preview(rig, key);
  check("a look at the processes that fails: the preview refuses", blind.status === 200 && code(blind) === "session_live", show(blind));
  got = await begin(rig, key);
  check("and so does the start, as company and not as a fault", refusedWith(got, "session_live"), show(got));
  drop(BLIND);
  got = await begin(rig, key);
  check("a dead daemon's session files refuse nothing", got.status === 201, show(got));
  fs.rmSync(dead, { recursive: true, force: true });
});

await section("checks", { auth: "single" }, async (rig) => {
  const nothing = (): string =>
    JSON.stringify([ran().length, fs.existsSync(WORKTREES) ? fs.readdirSync(WORKTREES).sort() : [], git(app.dir, "branch", "--list")]);
  const refuses = async (
    what: string,
    key: string,
    want: string,
    opts: { previews?: boolean; body?: ReturnType<typeof prepared> } = {},
  ): Promise<void> => {
    const before = nothing();
    const got = await post(rig, opts.body ?? prepared(key));
    check(`${what}: refused as ${want}, starting nothing`, got.status === 422 && refusedWith(got, want) && nothing() === before, show(got));
    if (opts.previews === false) return;
    const snapshot = (): string => JSON.stringify([nothing(), records(), git(app.dir, "for-each-ref")]);
    const had = snapshot();
    const p = await preview(rig, key);
    check(`and the preview says ${want}, changing nothing`, code(p) === want && snapshot() === had, show(p));
  };
  await refuses("no such ticket", "DRY-999999", "ticket_not_found");
  await refuses("a closed ticket", ticket({ category: "closed" }), "ticket_closed");
  await refuses("no review mode", ticket({ mode: null }), "no_review_mode");
  await refuses("a review mode nobody knows", ticket({ mode: "whatever" }), "no_review_mode");
  let key = ticket();
  trackerMode = "down";
  await refuses("a tracker that is down", key, "tracker_unavailable");
  trackerMode = "up";
  await refuses("an unknown repo", ticket({ repo: "nowhere" }), "unknown_repo");
  await refuses("a repo called ..", ticket({ repo: ".." }), "bad_repo_name");
  fs.mkdirSync(`${REPOS}/plain`, { recursive: true });
  await refuses("a folder that is no checkout", ticket({ repo: "plain" }), "not_a_checkout");
  makeRepo("lonely");
  git(`${REPOS}/lonely`, "remote", "remove", "origin");
  await refuses("no origin", ticket({ repo: "lonely" }), "no_origin");
  makeRepo("gone");
  git(`${REPOS}/gone`, "remote", "set-url", "origin", `ssh://stand-in${ORIGINS}/missing.git`);
  await refuses("a failing fetch", ticket({ repo: "gone" }), "fetch_failed", { previews: false });
  key = ticket();
  fs.mkdirSync(worktreeOf(key), { recursive: true });
  fs.writeFileSync(`${worktreeOf(key)}/theirs`, "x");
  await refuses("a plain folder where the worktree goes", key, "worktree_failed");
  check("which is left alone", file(`${worktreeOf(key)}/theirs`) === "x");
  key = ticket();
  git(app.dir, "branch", `agent/${key}`);
  git(app.dir, "worktree", "add", "-q", `${VERIFY}/elsewhere-${key}`, `agent/${key}`);
  await refuses("a branch checked out elsewhere", key, "worktree_failed", { previews: false });
  key = ticket();
  git(app.dir, "worktree", "add", "-q", "-b", `other-${key}`, worktreeOf(key));
  await refuses("a worktree on another branch", key, "worktree_other_branch");

  // The claim.
  key = ticket();
  const unclaimed = { ticket: key, run_id: crypto.randomUUID(), not_after: soon() };
  await refuses("a run the tracker never claimed", key, "run_not_claimed", { previews: false, body: unclaimed });
  const claims: Array<[string, Record<string, unknown>]> = [
    ["for another ticket", { ticket_id: ticketId("DRY-424242") }],
    ["that has ended", { ended_at: new Date().toISOString() }],
    ["that already has a session", { session_ref: "abc" }],
    ["claimed by another agent", { agent_id: crypto.randomUUID() }],
    ["whose answer lacks session_ref", { session_ref: undefined }],
    ["whose answer lacks ended_at", { ended_at: undefined }],
  ];
  for (const [what, over] of claims) {
    await refuses(`a run ${what}`, key, "run_not_claimed", { previews: false, body: prepared(key, over) });
  }

  // A held fetch: the 10 s limit, and the daemon answering meanwhile.
  key = ticket();
  const desk = await rig.c.spawn({ command: "shell" });
  const term = await rig.c.attach(desk, rig.c.owner);
  touch(HOLD_FETCH);
  const from = Date.now();
  const pending = post(rig, prepared(key));
  await sleep(1000);
  const t0 = Date.now();
  await rig.c.call("GET", "/healthz", undefined, undefined, {}, 3000);
  const health = Date.now() - t0;
  term.ws.send(JSON.stringify({ type: "input", data: "echo still-$((20+22))\r" }));
  const echoed = await until(() => term.raw().includes("still-42"), 3000);
  check("during a hung fetch /healthz and an attached terminal keep answering", health < 1000 && Boolean(echoed), `${health}ms echo ${Boolean(echoed)}`);
  const got = await pending;
  const took = Date.now() - from;
  drop(HOLD_FETCH);
  check("a fetch that hangs is refused at 10 s", refusedWith(got, "fetch_failed") && took > 9000 && took < 12_000, `${took}ms ${show(got)}`);
  term.ws.terminate();
  await kill(rig, desk);
});

await section(
  "worktrees-off",
  { auth: "single" },
  async (rig) => {
    const key = ticket();
    const got = await begin(rig, key);
    check("worktrees switched off: refused", refusedWith(got, "worktrees_off"), show(got));
    const p = await preview(rig, key);
    check("and the preview agrees", code(p) === "worktrees_off", show(p));
  },
  { DRYDOCK_WORKTREES: "0" },
);

await section("prompts", { auth: "single" }, async (rig) => {
  // By a computed path: the shell is checked as browser code, not as part of scripts/.
  const shell = path.join(import.meta.dirname, "../../shell/src/lib/agent-prompt.ts");
  const { expandAgentPrompt: shellExpand } = (await import(shell)) as {
    expandAgentPrompt: (template: string, vars: { key: string; repo: string }) => string;
  };
  const config = await rig.c.call("GET", "/api/config", rig.c.owner);
  const prompts = (config.json.desk as { agentPrompts: Record<string, string> }).agentPrompts;
  for (const mode of ["evidence", "decision", "full"]) {
    const key = ticket({ mode });
    const got = await begin(rig, key);
    const typed = file(`${RAN}/${String(got.json.session_id)}.prompt`)
      .replace(/\r$/, "")
      .replace(/^\x1b\[200~|\x1b\[201~$/g, "");
    check(
      `a ${mode} ticket is accepted and gets the whole ${mode} prompt`,
      got.status === 201 && typed === shellExpand(prompts[mode], { key, repo: "app" }),
      `${show(got)} ${typed.slice(0, 80)}`,
    );
  }
  const { expandAgentPrompt } = (await import(path.join(ROOT, "daemon/src/agent-prompt.ts"))) as {
    expandAgentPrompt?: typeof shellExpand;
  };
  const samples = [...Object.values(prompts), "{key} in {repo}", "{{key}} {{other}}", "{branch} {} {two words}", "{key}{key}", "$& {key}", "{repo}"];
  const differ = samples.filter((s) =>
    ["", "a$1"].some((repo) => expandAgentPrompt?.(s, { key: "DRY-1", repo }) !== shellExpand(s, { key: "DRY-1", repo })),
  );
  check("the daemon's and the shell's expansion agree on every example", differ.length === 0, differ.join(" | ").slice(0, 200));
});

for (const unattended of ["manual", "acceptEdits", "bypassPermissions"]) {
  await section(
    `mode-${unattended}`,
    { auth: "single" },
    async (rig) => {
      const key = ticket();
      const p = await preview(rig, key);
      check(`host set to ${unattended}: the preview says auto`, p.json.permission_mode === "auto" && p.json.refusal === null, show(p));
      const got = await begin(rig, key);
      const args = agentOf(String(got.json.session_id))?.args ?? [];
      check("and the agent is started in auto", got.status === 201 && args[args.indexOf("--permission-mode") + 1] === "auto", `${show(got)} ${args.join(" ")}`);
    },
    { DRYDOCK_AUTONOMOUS_PERMISSION_MODE: unattended },
  );
}

await section("existing", { auth: "single" }, async (rig) => {
  const make = (key: string): void => void git(app.dir, "worktree", "add", "-q", "-b", `agent/${key}`, worktreeOf(key), "origin/main");
  advance("app");
  const behind = ticket();
  make(behind);
  advance("app");
  let got = await begin(rig, behind);
  check("a clean worktree that is behind is moved forward", got.status === 201 && head(worktreeOf(behind)) === originHead("app"), show(got));
  const committed = ticket();
  make(committed);
  git(worktreeOf(committed), "commit", "-qm", "its own", "--allow-empty");
  let was = head(worktreeOf(committed));
  advance("app");
  got = await begin(rig, committed);
  check("one with commits of its own is left exactly", got.status === 201 && head(worktreeOf(committed)) === was, show(got));
  const dirty = ticket();
  make(dirty);
  fs.writeFileSync(`${worktreeOf(dirty)}/wip`, "mine");
  was = head(worktreeOf(dirty));
  advance("app");
  got = await begin(rig, dirty);
  check(
    "one with uncommitted files is left exactly",
    got.status === 201 && head(worktreeOf(dirty)) === was && file(`${worktreeOf(dirty)}/wip`) === "mine",
    show(got),
  );
  const branchOnly = ticket();
  git(app.dir, "branch", `agent/${branchOnly}`, "origin/main");
  advance("app");
  got = await begin(rig, branchOnly);
  check("an existing branch is reused, and moved forward", got.status === 201 && head(worktreeOf(branchOnly)) === originHead("app"), show(got));
});

await section("rows", { auth: "single" }, async (rig) => {
  const { c } = rig;
  const gone = (run: string): boolean => processesOf(sessionOf(run)).length === 0;
  const row = async (mode: string, what: string, want: string) => {
    agentMode(mode);
    const body = prepared(ticket());
    await post(rig, body);
    const end = await settled(rig, body.run_id);
    if (want === "started") {
      const status = (await c.info(sessionOf(body.run_id)))?.status;
      check(`${what}: started, and not stopped`, end.json.state === "started" && status === "running", show(end));
    } else {
      check(`${what}: refused as ${want}, nothing left running`, refusedWith(end, want) && gone(body.run_id), show(end));
    }
    return { body, end };
  };
  const exit = await row("exit", "the agent exits before its prompt", "agent_exited");
  example("look-up-refused", exit.end, exit.body.ticket);
  check("with its last line", String(exit.end.json.reason).includes("Invalid API key"), show(exit.end));
  await row("silent", "it never confirms", "no_prompt");
  await row("nomode", "a signal without a mode is not yet known", "no_prompt");
  await row("tool", "the prompt report is lost but a tool call arrives", "started");
  await row("turn", "the first sign is the end of its turn", "started");
  await row("slow", "the report is slow, within the limit", "started");
  const manual = await row("manual", "the CLI reports manual mode", "auto_unavailable");
  const answer = file(`${RAN}/${sessionOf(manual.body.run_id)}.answer`);
  check("its prompt hook got no leave to go on", answer.trim() !== "{}", answer);
  await row("confirm", "it confirms", "started");
  await row("slowstart", "a slow session-start hook holds the prompt", "started");
  await row("manual-tool", "the report is lost and a tool call names manual", "auto_unavailable");
  await row("manual-turn", "the report is lost and the end of a turn names manual", "auto_unavailable");

  // A tool call in the wrong mode is held and refused.
  agentMode("silent");
  let body = prepared(ticket());
  let pending = post(rig, body);
  await until(() => file(`${RAN}/${sessionOf(body.run_id)}.prompt`), 10_000);
  let id = sessionOf(body.run_id);
  const tool = await c
    .call("POST", "/hook/pretooluse", undefined, { permission_mode: "default", tool_name: "Bash", tool_input: { command: "true" } }, c.hookHeaders(id))
    .catch(() => undefined);
  await pending;
  check(
    "a tool call in the wrong mode is never allowed",
    !tool?.raw.includes('"allow"') && refusedWith(await settled(rig, body.run_id), "auto_unavailable") && gone(body.run_id),
    tool?.raw,
  );

  // Stopped by somebody, and taken over, before the prompt.
  body = prepared(ticket());
  pending = post(rig, body);
  await until(() => agentOf(sessionOf(body.run_id)), 10_000);
  await sleep(200);
  await kill(rig, sessionOf(body.run_id));
  await pending;
  let end = await settled(rig, body.run_id);
  check("stopped first: refused as stopped", refusedWith(end, "stopped") && gone(body.run_id), show(end));
  body = prepared(ticket());
  pending = post(rig, body);
  await until(() => agentOf(sessionOf(body.run_id)), 10_000);
  await sleep(200);
  id = sessionOf(body.run_id);
  await takeOver(rig, id);
  await pending;
  end = await settled(rig, body.run_id);
  await sleep(CONFIRM_MS + 1000);
  check("taken over first: started, and left running", end.json.state === "started" && (await c.info(id))?.status === "running", show(end));
});

await section(
  "limit",
  { auth: "single" },
  async (rig) => {
    const five = (): Promise<Answer[]> => Promise.all(Array.from({ length: 5 }, () => begin(rig, ticket())));
    const before = ran().length;
    let answers = await five();
    const started = answers.filter((a) => a.status === 201);
    check(
      "limit 2, five at once: exactly two run, three refused",
      started.length === 2 && answers.filter((a) => refusedWith(a, "run_limit")).length === 3 && ran().length === before + 2,
      answers.map(show).join(" | "),
    );
    const p = await preview(rig, ticket());
    check("the preview says the limit is reached", code(p) === "run_limit", show(p));
    await kill(rig, started[0]?.json.session_id);
    await sleep(500);
    let next = await begin(rig, ticket());
    check("an ending frees a place", next.status === 201, show(next));
    check("only one", refusedWith(await begin(rig, ticket()), "run_limit"));
    await takeOver(rig, String(started[1]?.json.session_id));
    next = await begin(rig, ticket());
    check("a take-over frees a place", next.status === 201, show(next));
    const restarted = await crash(rig);
    const held = await begin(restarted, ticket());
    check("after a restart the running ones still count", refusedWith(held, "run_limit"), show(held));
    // A refusal gives its place back.
    for (const s of await restarted.c.list()) await kill(restarted, s.id);
    await sleep(500);
    agentMode("exit");
    for (let i = 0; i < 3; i++) await begin(restarted, ticket());
    agentMode("confirm");
    answers = [await begin(restarted, ticket()), await begin(restarted, ticket())];
    check("refusals give their places back", answers.every((a) => a.status === 201), answers.map(show).join(" | "));
  },
  { DRYDOCK_TICKET_RUNS_MAX: "2" },
);

await section("unlimited", { auth: "single" }, async (rig) => {
  const answers = await Promise.all(Array.from({ length: 5 }, () => begin(rig, ticket())));
  check("limit 0: all five run", answers.every((a) => a.status === 201), answers.map(show).join(" | "));
});

await section("unstopped", { auth: "single" }, async (rig) => {
  /** The supervisor only, leaving the stand-in that ignores hang-up. */
  const endSupervisor = (run: string): void => {
    for (const pid of supervisorsOf(run)) process.kill(pid, "SIGKILL");
  };
  // A supervisor that never opens its socket.
  touch(HOLD_LISTEN);
  agentMode("deaf");
  let body = prepared(ticket());
  const got = await post(rig, body);
  let end = await settled(rig, body.run_id);
  check(
    "a supervisor that never listens: refused, with nothing left",
    refusedWith(end, "spawn_failed") && processesOf(sessionOf(body.run_id)).length === 0,
    `${show(got)} ${show(end)}`,
  );
  drop(HOLD_LISTEN);

  // An agent that ignores hang-up, its supervisor lost.
  body = prepared(ticket());
  let pending = post(rig, body);
  await until(() => agentOf(sessionOf(body.run_id)), 10_000);
  await sleep(300);
  let id = sessionOf(body.run_id);
  endSupervisor(id);
  await pending;
  end = await settled(rig, body.run_id);
  check("an agent ignoring hang-up is gone before the run is refused", end.json.state === "refused" && processesOf(id).length === 0, show(end));

  // A stop that does nothing.
  body = prepared(ticket());
  pending = post(rig, body);
  await until(() => agentOf(sessionOf(body.run_id)), 10_000);
  await sleep(300);
  id = sessionOf(body.run_id);
  const headers = rig.c.hookHeaders(id);
  touch(NOKILL);
  endSupervisor(id);
  await pending;
  // A stop's own bound is not fixed: failed looks lengthen it (DRY-143).
  await until(() => new RegExp(`could not stop the agent.*session=${id}`).test(file(`${VERIFY}/daemon.log`)), 30_000);
  const held = await lookUp(rig, body.run_id);
  check("while the agent can't be stopped the look-up says starting", held.json.state === "starting", show(held));
  check("and an error is logged with its pid", new RegExp(`could not stop the agent.*pid=.*${agentOf(id)?.pid}`).test(file(`${VERIFY}/daemon.log`)));
  const second = await post(rig, prepared(body.ticket));
  check("a second run on that ticket is refused", refusedWith(second, "session_live"), show(second));
  const over = await takeOver(rig, id);
  check("and it cannot be taken over", over.status === 409 || over.status === 404, show(over));
  // It is still running, so what it asks is refused: no gate for anyone to allow.
  const call = await rig.c
    .call("POST", "/hook/pretooluse", undefined, { permission_mode: "default", tool_name: "Bash", tool_input: { command: "true" } }, headers, 5_000)
    .catch((err: unknown) => ({ raw: String(err) }));
  check("and its tool calls are refused", call.raw.includes('"deny"'), call.raw.slice(0, 200));
  drop(NOKILL);
  end = await settled(rig, body.run_id, 20_000);
  check("once it can be stopped it is, and the run refused", end.json.state === "refused" && processesOf(id).length === 0, show(end));
});

/** git's pipes held open by something a hook or helper left behind. */
await section("lingering", { auth: "single" }, async (rig) => {
  const timed = async (body: ReturnType<typeof prepared>): Promise<{ end: Answer; took: number }> => {
    const from = Date.now();
    await post(rig, body);
    const end = await settled(rig, body.run_id, 25_000);
    return { end, took: Date.now() - from };
  };
  const quick = async (what: string): Promise<void> => {
    const { end, took } = await timed(prepared(ticket()));
    check(`${what}: the run starts, without waiting for it`, end.json.state === "started" && took < 10_000, `${took}ms ${show(end)}`);
    if (end.json.session_id) await kill(rig, end.json.session_id);
  };
  const givenUp = async (what: string, want: string, holds: string[]): Promise<void> => {
    const key = ticket();
    holds.forEach(touch);
    const { end, took } = await timed(prepared(key));
    check(`${what}: refused as ${want} at its deadline`, refusedWith(end, want) && took < 20_000, `${took}ms ${show(end)}`);
    holds.forEach(drop);
    check(`${what}: no worktree is left unfinished`, Boolean(await until(() => !fs.existsSync(worktreeOf(key)), 15_000)));
    const again = await timed(prepared(key));
    check(`${what}: the ticket is free again`, again.end.json.state === "started", show(again.end));
    if (again.end.json.session_id) await kill(rig, again.end.json.session_id);
  };

  touch(LINGER);
  await quick("ssh leaves a process behind");
  drop(LINGER);
  await givenUp("a hung fetch that left one", "fetch_failed", [LINGER, HOLD_FETCH]);

  const hook = `${app.dir}/.git/hooks/post-checkout`;
  fs.writeFileSync(
    hook,
    `#!/bin/sh\n[ -e ${LINGER} ] && setsid sleep 45 &\nwhile [ -e ${HOLD_CHECKOUT} ]; do sleep 0.05; done\n`,
    { mode: 0o755 },
  );
  touch(LINGER);
  await quick("a checkout hook leaves a process behind");
  drop(LINGER);
  await givenUp("a hung checkout that left one", "worktree_failed", [LINGER, HOLD_CHECKOUT, SHORT_CHECKOUT]);
  fs.rmSync(hook);
});

// No tracker today has both review modes and no runs, so make one: a copy of
// the daemon whose Switchyard provider cannot be asked about a claim.
if (!ONLY || ONLY.includes("no-claims")) {
  const copy = `${VERIFY}/no-claims`;
  fs.cpSync(`${ROOT}/daemon/src`, `${copy}/daemon/src`, { recursive: true });
  for (const f of ["package.json", "daemon/package.json", "daemon/tsconfig.json", "tsconfig.base.json"]) {
    if (fs.existsSync(`${ROOT}/${f}`)) fs.copyFileSync(`${ROOT}/${f}`, `${copy}/${f}`);
  }
  for (const f of ["node_modules", "daemon/node_modules"]) fs.symlinkSync(`${ROOT}/${f}`, `${copy}/${f}`);
  const provider = `${copy}/daemon/src/tracker/switchyard.ts`;
  fs.writeFileSync(provider, fs.readFileSync(provider, "utf8").replace("async claim(", "async unasked("));
  await section("no-claims", { auth: "single" }, async (rig) => {
    await stop(rig.daemon);
    await start(copy, PORT, rig.extra);
    const login = new Client(PORT, rig.c.owner);
    const before = ran().length;
    const got = await post({ ...rig, c: login }, prepared(ticket()));
    check("a tracker with no runs: refused as claim_unsupported", refusedWith(got, "claim_unsupported") && ran().length === before, show(got));
  });
}

/** Kill the daemon at each step of a start, and see what comes back. */
await section("crashes", { auth: "single" }, async (first) => {
  let rig = first;
  const hook = `${app.dir}/.git/hooks/post-checkout`;
  fs.writeFileSync(hook, `#!/bin/sh\nwhile [ -e ${HOLD_CHECKOUT} ]; do sleep 0.05; done\n`, { mode: 0o755 });
  const fetching = (): boolean =>
    fs.readdirSync("/proc").some((p) => /^\d+$/.test(p) && argvOf(p).includes(`${ORIGINS}/app.git`));
  const steps: Array<{ what: string; hold: () => void; reached: (run: string, key: string) => boolean; release: () => void }> = [
    { what: "the record written", hold: () => void (trackerMode = "hang"), reached: (run) => Boolean(record(run)) && hung.length > 0, release: () => void (trackerMode = "up") },
    { what: "fetching", hold: () => touch(HOLD_FETCH), reached: fetching, release: () => drop(HOLD_FETCH) },
    { what: "the worktree half made", hold: () => touch(HOLD_CHECKOUT), reached: (_run, key) => fs.existsSync(`${worktreeOf(key)}/.git`), release: () => drop(HOLD_CHECKOUT) },
    { what: "the supervisor launched, not yet listening", hold: () => touch(HOLD_LISTEN), reached: (run) => supervisorsOf(sessionOf(run)).length > 0, release: () => drop(HOLD_LISTEN) },
    { what: "the agent up, not yet prompted", hold: () => agentMode("silent"), reached: (run) => Boolean(agentOf(sessionOf(run))), release: () => agentMode("confirm") },
  ];
  for (const step of steps) {
    const key = ticket();
    const body = prepared(key);
    step.hold();
    const pending = post(rig, body).catch(() => undefined);
    const got = await until(() => step.reached(body.run_id, key), 15_000);
    check(`${step.what}: reached`, Boolean(got));
    await sleep(200);
    rig = await crash(rig);
    await pending;
    const meanwhile = await lookUp(rig, body.run_id);
    check(`${step.what}: the look-up is never 404`, meanwhile.status === 200, show(meanwhile));
    if (step.what === "the worktree half made") {
      await sleep(1000);
      const waiting = await lookUp(rig, body.run_id);
      const desk = await rig.c.call("POST", "/api/sessions", rig.c.owner, { command: "shell", ticket: key, cwd: app.dir });
      check("while git still runs the run is starting", waiting.json.state === "starting", show(waiting));
      check("and a spawn from the desk won't move into the folder", desk.status === 409, show(desk));
    }
    step.release();
    const end = await settled(rig, body.run_id);
    check(
      `${step.what}: settles refused with nothing left`,
      refusedWith(end, "daemon_restarted") && processesOf(sessionOf(body.run_id)).length === 0,
      show(end),
    );
    if (step.what === "the worktree half made") check("and the unfinished folder is gone", !fs.existsSync(worktreeOf(key)));
    const again = await begin(rig, key);
    check(`${step.what}: a new start on the ticket then works`, again.status === 201, show(again));
    await kill(rig, again.json.session_id);
  }
  drop(hook);
  const body = prepared(ticket());
  const started = await post(rig, body);
  rig = await crash(rig);
  const after = await lookUp(rig, body.run_id);
  const info = await rig.c.info(String(started.json.session_id));
  check(
    "confirmed, then killed: still started, the same session adopted",
    after.json.state === "started" && after.json.session_id === started.json.session_id && info?.status === "running",
    `${show(after)} ${info?.status}`,
  );

  // Records are kept seven days.
  await kill(rig, started.json.session_id);
  await sleep(500);
  const old = record(body.run_id)!;
  fs.writeFileSync(`${RECORDS}/${body.run_id}.json`, JSON.stringify({ ...old, created_at: Date.now() - 8 * 24 * 60 * 60 * 1000 }));
  touch(BLIND);
  rig = await crash(rig);
  check("it is kept while the processes cannot be looked at", (await lookUp(rig, body.run_id)).status === 200);
  drop(BLIND);
  rig = await crash(rig);
  check("a week-old record whose session is gone is deleted", (await lookUp(rig, body.run_id)).status === 404);
});

if (!ONLY) check("every example file was used", unused.size === 0, [...unused].join(" "));

tracker.close();
tracker.closeAllConnections();
reap();
endStandIns();
console.log(`\n${tally.passes} passed, ${tally.failures} failed, ${tally.skipped} skipped  (rig: ${VERIFY})`);
process.exit(tally.failures ? 1 : 0);
