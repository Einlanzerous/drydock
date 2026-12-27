// DRY-140: the tracker is told how a ticket run ended, once, and a handed-back
// session is closed without ever taking one off somebody who is using it.
//
// RIG — nothing to start by hand, Linux only, no real CLI or tracker. The code
// under test signals processes, so run it where `/proc` holds only what the
// harness started if you can:
//   (cd daemon && node --import tsx ../scripts/verify/ticket-run-endings.mts)
// Daemon on :4440 (PORT) and a stand-in Switchyard on the port after it. The
// accounts and history checks need a Postgres it may create databases in
// (DRY106_DATABASE_URL); without one they are SKIPPED, and said so. About five
// minutes.
//
// The stand-in `claude` waits for the prompt the daemon types, then does what
// the harness tells it to: run a hook command out of the `--settings` file it
// was given, as the CLI would, print, or exit. The stand-in Switchyard keeps
// Switchyard's own rules for a run (a repeat of the same ending is a 200, any
// other is a 409 `run_ended`, and a `done` before the ending records `unknown`).
//
// Every wait is turned down by its knob. ONLY=a,b runs those sections only.
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>.
// The README lists the measured counts.
import { type ChildProcess, execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import {
  check,
  Client,
  daemons,
  DATABASE_URL,
  freshDatabase,
  inRun,
  issue,
  ONLY,
  openGate,
  PASSWORD,
  PORT as BASE,
  reap,
  ROOT,
  script,
  skip,
  sleep,
  start,
  stop,
  tally,
  until,
  VERIFY,
} from "./access-rig.mjs";

const PORT = process.env.PORT ? BASE : 4440;
const TRACKER_PORT = PORT + 1;

const SETTLE_MS = 1500;
const BUSY_MS = 8000;
const LINGER_MS = 4000;
const QUIET_MS = 5000;

const RAN = `${VERIFY}/ran`;
const CMD = `${VERIFY}/cmd`;
const ORIGINS = `${VERIFY}/origins`;
const REPOS = `${VERIFY}/repos`;
const HOME = `${VERIFY}/home`;
const SESSIONS = `${VERIFY}/sessions-${PORT}`;
const RECORDS = `${SESSIONS}/ticket-runs`;
const RUNS = `${VERIFY}/runs`;
const HOLD_FETCH = `${VERIFY}/hold-fetch`;
const NOKILL = `${VERIFY}/nokill`;
const AGENT_MODE = `${VERIFY}/agent-mode`;
for (const dir of [RAN, CMD, ORIGINS, REPOS, HOME]) fs.mkdirSync(dir, { recursive: true });

// --- stand-ins --------------------------------------------------------------

fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/usr/bin/env node
const fs = require("fs"), cp = require("child_process");
const id = process.env.DRYDOCK_SESSION_ID;
const args = process.argv.slice(2);
let mode = "confirm";
try { mode = fs.readFileSync(${JSON.stringify(AGENT_MODE)}, "utf8"); } catch {}
fs.writeFileSync(${JSON.stringify(RAN)} + "/" + id + ".json", JSON.stringify({ pid: process.pid }));
if (mode === "exit") { console.log("Invalid API key - please run /login"); process.exit(1); }
const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
const hook = (event, extra) => {
  const command = settings.hooks[event]?.[0]?.hooks[0].command;
  if (!command) return Promise.resolve("no hook");
  const child = cp.spawn("sh", ["-c", command], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: "cli-" + id, permission_mode: "auto", ...extra }));
  return new Promise((r) => child.on("close", () => r(out)));
};
let typed = "", prompted = false;
process.stdin.setRawMode(true);
process.stdin.on("data", (d) => {
  const text = d.toString();
  typed += text;
  // Echo what a person types, as a TUI does; its escape reports draw nothing.
  if (prompted && !text.startsWith("\\x1b[I") && !text.startsWith("\\x1b[O")) process.stdout.write(text.replace(/\\r/g, "\\r\\n"));
  if (prompted || !typed.includes("\\r")) return;
  prompted = true;
  setTimeout(() => hook("UserPromptSubmit", { prompt: typed }), mode === "slow" ? 13000 : 0);
});
console.log("ready");
const dir = ${JSON.stringify(CMD)} + "/" + id;
fs.mkdirSync(dir, { recursive: true });
let drawing;
setInterval(() => {
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".cmd")).sort()) {
    const c = JSON.parse(fs.readFileSync(dir + "/" + name, "utf8"));
    fs.rmSync(dir + "/" + name);
    const done = (out) => fs.writeFileSync(dir + "/" + name + ".done", String(out));
    if (c.hook) hook(c.hook, c.extra).then(done);
    else if (c.say !== undefined) { process.stdout.write(c.say + "\\r\\n"); done(""); }
    else if (c.draw !== undefined) {
      clearInterval(drawing);
      if (c.draw) drawing = setInterval(() => process.stdout.write("."), c.draw);
      done("");
    }
    else if (c.leave) {
      // Something the agent started that outlives it.
      const left = cp.spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
      left.unref();
      done(left.pid);
    }
    else if (c.deaf) { for (const s of ["SIGHUP", "SIGTERM", "SIGINT"]) process.on(s, () => {}); done(""); }
    else if (c.exit !== undefined) { done(""); process.exit(c.exit); }
  }
}, 40);
`,
  { mode: 0o755 },
);
fs.writeFileSync(
  `${VERIFY}/bin/fake-ssh`,
  `#!/bin/sh
for a; do last=$a; done
while [ -e ${HOLD_FETCH} ]; do sleep 0.05; done
exec sh -c "$last"
`,
  { mode: 0o755 },
);
// Loaded into the daemon: signals that do nothing, for an agent that won't stop.
fs.writeFileSync(
  `${VERIFY}/preload.mjs`,
  `import fs from "node:fs";
if (!process.argv[1]?.includes("supervisor/main")) {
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

interface Run {
  id: string;
  key: string;
  session_ref: string | null;
  host?: string;
  branch?: string;
  usage_session_id?: string;
  ended_at: number | null;
  outcome?: string;
  reason?: string;
}
interface Seen {
  at: number;
  what: "patch" | "end" | "done";
  run?: string;
  body: Record<string, unknown>;
  status: number;
}
const tickets = new Set<string>();
const runs = new Map<string, Run>();
let seen: Seen[] = [];
const ME = crypto.randomUUID();
/** `down` answers everything with a 500; `end` overrides what an ending gets. */
let trackerDown = false;
let endStatus: number | undefined;
const ticketId = (key: string): string => {
  const h = crypto.createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const tracker = http.createServer((req, res) => {
  const url = new URL(req.url!, "http://stub");
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const reply = (status: number, json: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    };
    const fail = (status: number, code: string): void => reply(status, { error: { details: { code } } });
    const patch = req.method === "PATCH" && url.pathname.match(/^\/v1\/runs\/([^/]+)$/);
    const end = req.method === "POST" && url.pathname.match(/^\/v1\/runs\/([^/]+)\/end$/);
    const presence = req.method === "POST" && url.pathname.match(/^\/v1\/tickets\/([^/]+)\/presence$/);
    if (patch || end || (presence && body.state === "done")) {
      const id = patch ? patch[1] : end ? end[1] : undefined;
      const note = (status: number): void =>
        void seen.push({ at: Date.now(), what: patch ? "patch" : end ? "end" : "done", run: id, body, status });
      const answer = (status: number, code = ""): void => {
        note(status);
        if (status === 200) reply(200, {});
        else fail(status, code);
      };
      if (trackerDown) return answer(500);
      if (end && endStatus !== undefined) return answer(endStatus, endStatus === 409 ? "run_ended" : "no");
      if (presence) {
        const open = [...runs.values()].find((r) => r.session_ref === body.session_ref && r.ended_at === null);
        if (open) Object.assign(open, { ended_at: Date.now(), outcome: "unknown" });
        return answer(200);
      }
      const run = runs.get(id!);
      if (!run) return answer(404);
      if (patch) {
        if (run.ended_at !== null) return answer(409, "run_ended");
        Object.assign(run, body);
        return answer(200);
      }
      if (body.outcome === "failed" && !body.reason) return answer(422);
      if (run.ended_at !== null) return answer(run.outcome === body.outcome ? 200 : 409, "run_ended");
      Object.assign(run, { ended_at: Date.now(), outcome: body.outcome, reason: body.reason });
      return answer(200);
    }
    if (req.method === "POST") return reply(200, {});
    if (trackerDown) return reply(500, {});
    if (url.pathname === "/v1/users/me") return reply(200, { id: ME });
    const one = url.pathname.match(/^\/v1\/runs\/([^/]+)$/);
    if (one) {
      const run = runs.get(one[1]);
      return run
        ? reply(200, { id: run.id, ticket_id: ticketId(run.key), agent_id: ME, session_ref: run.session_ref, ended_at: run.ended_at })
        : reply(404, {});
    }
    const t = url.pathname.match(/^\/v1\/tickets\/([^/]+)$/);
    if (!t || !tickets.has(t[1])) return reply(404, {});
    reply(200, {
      id: ticketId(t[1]),
      key: t[1],
      title: t[1],
      status: { category: "in_progress" },
      review_mode: "evidence",
      project: { key: "DRY", repo_url: "https://example.invalid/x/app" },
      description: "body",
      comments: [],
    });
  });
});
await new Promise<void>((r) => tracker.listen(TRACKER_PORT, "127.0.0.1", r));

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
{
  const work = `${ORIGINS}/app.work`;
  fs.mkdirSync(work);
  git(work, "init", "-q");
  git(work, "commit", "-qm", "one", "--allow-empty");
  git(ORIGINS, "clone", "-q", "--bare", work, `${ORIGINS}/app.git`);
  git(ORIGINS, "clone", "-q", `${ORIGINS}/app.git`, `${REPOS}/app`);
  git(`${REPOS}/app`, "remote", "set-url", "origin", `ssh://stand-in${ORIGINS}/app.git`);
}

// --- reading what happened ----------------------------------------------------

const file = (p: string): string => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
};
const agentPid = (id: string): number | undefined => {
  try {
    return (JSON.parse(fs.readFileSync(`${RAN}/${id}.json`, "utf8")) as { pid: number }).pid;
  } catch {
    return undefined;
  }
};
const agentAlive = (id: string): boolean => file(`/proc/${agentPid(id)}/cmdline`).includes(`${VERIFY}/bin/claude`);
const endStandIns = (): void => {
  for (const f of fs.readdirSync(RAN)) {
    const id = f.slice(0, -5);
    if (agentAlive(id)) process.kill(agentPid(id)!, "SIGKILL");
  }
};
const record = (runId: string): Record<string, unknown> => {
  try {
    return JSON.parse(fs.readFileSync(`${RECORDS}/${runId}.json`, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
};
const outcomeOf = (runId: string): string | undefined => (record(runId).outcome as { result?: string } | undefined)?.result;
const of = (runId: string, what: Seen["what"]): Seen[] => seen.filter((s) => s.run === runId && s.what === what);
const ends = (runId: string): Seen[] => of(runId, "end");
const shown = (runId: string): string => ends(runId).map((e) => `${e.status}:${e.body.outcome} ${String(e.body.reason ?? "").slice(0, 80)}`).join(" | ") || "no ending sent";
const handoffOf = (session: string): string => {
  try {
    return fs.readdirSync(RUNS).map((f) => file(`${RUNS}/${f}`)).find((t) => t.includes(`- Session: ${session}`)) ?? "";
  } catch {
    return "";
  }
};

// --- the daemon ---------------------------------------------------------------

interface Posture {
  auth: "off" | "single" | "multi";
  db?: boolean;
}
interface Rig {
  daemon: ChildProcess;
  c: Client;
  token: string;
  posture: Posture;
  env: Record<string, string>;
}
const env = (extra: Record<string, string>): Record<string, string> => ({
  HOME,
  NODE_OPTIONS: `--import ${VERIFY}/preload.mjs`,
  GIT_SSH: `${VERIFY}/bin/fake-ssh`,
  GIT_SSH_VARIANT: "ssh",
  DRYDOCK_TRACKER: "switchyard",
  DRYDOCK_SWITCHYARD_URL: `http://127.0.0.1:${TRACKER_PORT}`,
  DRYDOCK_SWITCHYARD_TOKEN: "stand-in",
  DRYDOCK_REPOS_ROOT: REPOS,
  DRYDOCK_SPAWN_READY_MS: "3000",
  DRYDOCK_TICKET_RUNS_MAX: "0",
  DRYDOCK_TICKET_RUN_SETTLE_MS: String(SETTLE_MS),
  DRYDOCK_TICKET_RUN_BUSY_SETTLE_MS: String(BUSY_MS),
  DRYDOCK_TICKET_RUN_LINGER_MS: "0",
  DRYDOCK_TICKET_RUN_QUIET_MS: "0",
  DRYDOCK_TICKET_RUN_RETRY_MS: "200",
  DRYDOCK_PRESENCE_HEARTBEAT_MS: "1000",
  ...extra,
});
let holders = 0;
async function boot(posture: Posture, extra: Record<string, string> = {}, token?: string, full?: Record<string, string>): Promise<Rig> {
  full ??= env({
    ...(posture.auth === "off" ? {} : { DRYDOCK_AUTH_PASSWORD: PASSWORD }),
    ...(posture.auth === "multi" ? { DRYDOCK_MULTI_USER: "1", DRYDOCK_TICKET_RUN_OWNER: "owner" } : {}),
    ...(posture.db ? { DRYDOCK_DATABASE_URL: await freshDatabase() } : {}),
    ...extra,
  });
  if (token === undefined) {
    await script(PORT, ["list"], full);
    token = await issue(PORT, `sy-${++holders}`, "--audience", "start");
  }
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
  return { daemon, c: new Client(PORT, session), token, posture, env: full };
}
async function down(rig: Rig): Promise<void> {
  const gone = new Promise((r) => rig.daemon.once("exit", r));
  rig.daemon.kill("SIGKILL");
  await gone;
  daemons.delete(rig.daemon);
}
/** The same daemon again, its environment changed by `over`. */
const up = (rig: Rig, over: Record<string, string> = {}): Promise<Rig> =>
  boot(rig.posture, {}, rig.token, { ...rig.env, ...over });
async function crash(rig: Rig, over: Record<string, string> = {}): Promise<Rig> {
  await down(rig);
  return up(rig, over);
}

// --- a run --------------------------------------------------------------------

interface Started {
  run: string;
  id: string;
  key: string;
}
let nextTicket = 0;
function prepared(): { ticket: string; run_id: string; not_after: string } {
  const key = `DRY-${++nextTicket}`;
  tickets.add(key);
  const run_id = crypto.randomUUID();
  runs.set(run_id, { id: run_id, key, session_ref: null, ended_at: null });
  return { ticket: key, run_id, not_after: new Date(Date.now() + 120_000).toISOString() };
}
const post = (rig: Rig, body: unknown) => rig.c.call("POST", "/api/ticket-runs", rig.token, body, {}, 40_000);
async function begin(rig: Rig): Promise<Started> {
  const body = prepared();
  const got = await post(rig, body);
  if (got.json.state !== "started") throw new Error(`did not start: ${got.status} ${got.raw.slice(0, 200)}`);
  return { run: body.run_id, id: String(got.json.session_id), key: body.ticket };
}
let commands = 0;
/** Tell the stand-in agent to do something, and wait until it has. */
async function cli(id: string, command: Record<string, unknown>): Promise<string> {
  const dir = `${CMD}/${id}`;
  const name = `${dir}/${String(++commands).padStart(6, "0")}.cmd`;
  await until(() => fs.existsSync(dir), 5000);
  fs.writeFileSync(`${name}.tmp`, JSON.stringify(command));
  fs.renameSync(`${name}.tmp`, name);
  if (!(await until(() => fs.existsSync(`${name}.done`), 20_000))) throw new Error(`the agent never did ${JSON.stringify(command)}`);
  return file(`${name}.done`);
}
const stopHook = (id: string, extra: Record<string, unknown> = {}) =>
  cli(id, { hook: "Stop", extra: { background_tasks: [], session_crons: [], ...extra } });
const tool = (id: string) =>
  cli(id, { hook: "PostToolUse", extra: { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: `toolu_${crypto.randomUUID()}` } });
const callTool = (id: string) =>
  cli(id, { hook: "PreToolUse", extra: { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: `toolu_${crypto.randomUUID()}` } });
/** A question the CLI is about to ask under `auto`, which the daemon gates. */
const ask = (id: string) =>
  cli(id, { hook: "PermissionRequest", extra: { tool_name: "Bash", tool_input: { command: "rm x" }, tool_use_id: `toolu_${crypto.randomUUID()}` } });
const type = async (rig: Rig, id: string, data: string): Promise<void> => {
  const term = await rig.c.attach(id, rig.c.owner);
  (term.ws as { send(d: string): void }).send(JSON.stringify({ type: "input", data }));
  await sleep(150);
  term.ws.terminate();
};
const listed = async (rig: Rig, id: string): Promise<boolean> => (await rig.c.info(id))?.status === "running";
const closed = (rig: Rig, id: string, ms = 20_000) => until(async () => !(await listed(rig, id)) && !agentAlive(id), ms);
const ended = (run: string, ms = 12_000) => until(() => ends(run).some((e) => e.status === 200), ms);
const kill = (rig: Rig, id: string) => rig.c.call("POST", `/api/sessions/${id}/kill`, rig.c.owner);
const takeOver = (rig: Rig, id: string) =>
  rig.c.call("POST", `/api/sessions/${id}/autonomy`, rig.c.owner, { autonomous: false });
/** Exactly one ending reached the tracker, and it was this one. */
function one(label: string, r: Started, outcome: string, reason?: RegExp): void {
  const all = ends(r.run);
  check(
    label,
    all.length === 1 && all[0].status === 200 && all[0].body.outcome === outcome && (!reason || reason.test(String(all[0].body.reason))),
    shown(r.run),
  );
}
const none = (label: string, r: Started): void => check(label, ends(r.run).length === 0, shown(r.run));

async function section(name: string, posture: Posture, extra: Record<string, string>, body: (rig: Rig) => Promise<void>): Promise<void> {
  if (ONLY && !ONLY.includes(name)) return;
  inRun(name);
  console.log(`\n=== ${name} ===`);
  seen = [];
  runs.clear();
  try {
    await body(await boot(posture, extra));
  } catch (err) {
    check("the section ran to its end", false, String(err).slice(0, 300));
  } finally {
    for (const f of [HOLD_FETCH, NOKILL, AGENT_MODE]) fs.rmSync(f, { force: true });
    trackerDown = false;
    endStatus = undefined;
    for (const d of [...daemons]) await stop(d);
    reap();
    endStandIns();
    fs.rmSync(SESSIONS, { recursive: true, force: true });
  }
}

// --- sections -------------------------------------------------------------------

async function happy(rig: Rig): Promise<void> {
  const r = await begin(rig);
  await until(() => of(r.run, "patch").some((p) => p.status === 200), 8000);
  const run = runs.get(r.run)!;
  check(
    "the tracker is told the session, host, branch and the CLI's own id",
    run.session_ref === r.id && Boolean(run.host) && run.branch === `agent/${r.key}` && run.usage_session_id === `cli-${r.id}`,
    JSON.stringify(run),
  );
  none("nothing is ended while the agent works", r);
  await stopHook(r.id);
  await ended(r.run);
  one("a hand-back is reported as finished", r, "finished");
  await stopHook(r.id);
  await sleep(SETTLE_MS + 1000);
  check("and a later turn reports nothing more", ends(r.run).length === 1, shown(r.run));
  await kill(rig, r.id);
  await until(() => seen.some((s) => s.what === "done" && s.body.session_ref === r.id), 8000);
  check("nor does the session's end", ends(r.run).length === 1 && runs.get(r.run)!.outcome === "finished", shown(r.run));
}

await section("happy-off", { auth: "off" }, {}, happy);
await section("happy-single", { auth: "single" }, {}, happy);
if (!DATABASE_URL) skip("accounts on Postgres", "set DRY106_DATABASE_URL");
else await section("happy-multi", { auth: "multi", db: true }, {}, happy);

await section("outcomes", { auth: "single" }, { DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS: "2000" }, async (rig) => {
  let r = await begin(rig);
  await stopHook(r.id, { background_tasks: [{ id: "t", type: "shell", status: "running" }] });
  await sleep(SETTLE_MS + 2000);
  none("a turn that left a background task ends nothing", r);
  await callTool(r.id).catch(() => "");
  await stopHook(r.id);
  await ended(r.run);
  one("until the agent finishes", r, "finished");

  r = await begin(rig);
  await stopHook(r.id, { session_crons: [{ id: "c", schedule: "1 2 3 4 *", recurring: false }] });
  await sleep(SETTLE_MS + 2000);
  none("nor one with a wake-up pending", r);

  r = await begin(rig);
  await cli(r.id, { hook: "StopFailure", extra: { error: "rate_limit", error_details: "429 Too Many Requests" } });
  await ended(r.run);
  one("an API error is failed, with the error", r, "failed", /rate_limit.*429/);

  r = await begin(rig);
  await cli(r.id, { exit: 0 });
  await ended(r.run);
  one("a clean exit is finished", r, "finished");

  r = await begin(rig);
  await cli(r.id, { exit: 3 });
  await ended(r.run);
  one("a crash is failed", r, "failed", /3/);

  r = await begin(rig);
  await kill(rig, r.id);
  await ended(r.run);
  one("a stop is stopped", r, "stopped");

  r = await begin(rig);
  await ask(r.id).catch(() => "");
  // The denial ends the CLI's turn, which must not read as finished.
  await stopHook(r.id).catch(() => "");
  await ended(r.run);
  await sleep(SETTLE_MS + 500);
  one("a gate nobody answers is failed", r, "failed", /unanswered/);

  fs.writeFileSync(AGENT_MODE, "exit");
  const refused = prepared();
  const got = await post(rig, refused);
  check("a start whose agent exits is refused", got.json.state === "refused", got.raw);
  await ended(refused.run_id);
  one("and reported as failed, with the reason", { run: refused.run_id, id: "", key: "" }, "failed", /agent_exited/);
  fs.rmSync(AGENT_MODE);

  const taken = prepared();
  runs.get(taken.run_id)!.session_ref = "somebody-elses";
  const not = await post(rig, taken);
  await sleep(1500);
  check(
    "a refused run that was never ours to start is left alone",
    not.json.code === "run_not_claimed" && ends(taken.run_id).length === 0 && runs.get(taken.run_id)!.ended_at === null,
    `${not.raw} ${shown(taken.run_id)}`,
  );

  // A start that answered 202, and nobody ever looks up.
  fs.writeFileSync(AGENT_MODE, "slow");
  const slow = prepared();
  const pending = await post(rig, slow);
  fs.rmSync(AGENT_MODE);
  await until(() => of(slow.run_id, "patch").length, 15_000);
  const late = runs.get(slow.run_id)!;
  check(
    "after a 202 nobody follows up, the tracker still has the session",
    pending.status === 202 && Boolean(late.session_ref && late.host && late.branch),
    `${pending.status} ${JSON.stringify(late)}`,
  );
});

await section("sendback", { auth: "single" }, { DRYDOCK_TICKET_RUN_LINGER_MS: "1000" }, async (rig) => {
  // A repo's own Stop hook: ours is heard, theirs runs on, then the agent works.
  const r = await begin(rig);
  await cli(r.id, { draw: 300 });
  await stopHook(r.id);
  await sleep(SETTLE_MS * 3);
  none("a second Stop hook still running ends nothing, the screen redrawing", r);
  await callTool(r.id).catch(() => "");
  await sleep(BUSY_MS - SETTLE_MS * 3 + 2000);
  none("and the tool call after it cancels that end of turn", r);
  check("nor is the session closed", await listed(rig, r.id));

  await stopHook(r.id);
  await sleep(BUSY_MS - 2500);
  none("a terminal that never falls quiet is not yet enough", r);
  await ended(r.run, 6000);
  one("the longer limit is", r, "finished");
  await sleep(3000);
  check("and a terminal still drawing is not closed", await listed(rig, r.id));
  await cli(r.id, { draw: 0 });
  await closed(rig, r.id);
  check("quiet, it is", !(await listed(rig, r.id)));
});

await section("linger", { auth: "single" }, { DRYDOCK_TICKET_RUN_LINGER_MS: String(LINGER_MS), DRYDOCK_TICKET_RUNS_MAX: "2" }, async (rig) => {
  const r = await begin(rig);
  await stopHook(r.id);
  await ended(r.run);
  await sleep(LINGER_MS - 2000);
  check("a handed-back session stays open for the wait", await listed(rig, r.id));
  await closed(rig, r.id);
  check("then it is closed, and nothing of it is left", !(await listed(rig, r.id)) && !agentAlive(r.id));
  const handoff = handoffOf(r.id);
  check(
    "its handoff does not say it was stopped",
    /- Outcome: ended its turn/.test(handoff),
    handoff.split("\n")[2],
  );
  await sleep(1500);
  one("and the run stays finished", r, "finished");
  check("the record says so too", outcomeOf(r.run) === "finished" && record(r.run).closing === true);

  // The place under the limit.
  const a = await begin(rig);
  const b = await begin(rig);
  const third = await post(rig, prepared());
  check("two working runs fill a limit of two", third.json.code === "run_limit", third.raw);
  await stopHook(a.id);
  await ended(a.run);
  const after = await post(rig, prepared());
  check("a hand-back gives its place back", after.json.state === "started", after.raw);
  await callTool(a.id).catch(() => "");
  await kill(rig, String(after.json.session_id));
  await kill(rig, b.id);
  const again = await post(rig, prepared());
  const full = await post(rig, prepared());
  check("one that resumed counts again", again.json.state === "started" && full.json.code === "run_limit", `${again.raw} ${full.raw}`);
  await sleep(LINGER_MS + SETTLE_MS + 1000);
  check("and is not closed, though it had handed back once", await listed(rig, a.id));
  await kill(rig, a.id);
  await kill(rig, String(again.json.session_id));

  const cases: Array<[string, (x: Started) => Promise<unknown>, boolean]> = [
    ["a submitted line cancels the close", (x) => type(rig, x.id, "one more thing\r"), true],
    ["a tool call cancels it", (x) => callTool(x.id), true],
    ["a new prompt cancels it", (x) => cli(x.id, { hook: "UserPromptSubmit", extra: { prompt: "go on" } }), true],
    ["half-typed text does not", (x) => type(rig, x.id, "half a tho"), false],
    ["nor does a focus report", (x) => type(rig, x.id, "\x1b[I"), false],
  ];
  for (const [what, act, stays] of cases) {
    const x = await begin(rig);
    await stopHook(x.id);
    await ended(x.run);
    await act(x);
    await sleep(LINGER_MS + SETTLE_MS + 2500);
    check(what, (await listed(rig, x.id)) === stays, stays ? "was closed" : "still open");
    if (stays) {
      await stopHook(x.id);
      await closed(rig, x.id);
      check(`${what}: the next hand-back starts the wait again`, !(await listed(rig, x.id)) && ends(x.run).length === 1, shown(x.run));
    }
  }

  const x = await begin(rig);
  await stopHook(x.id);
  await ended(x.run);
  const answered = rig.c.gate(x.id, "Bash", { command: "rm x" });
  await sleep(LINGER_MS + SETTLE_MS + 2000);
  check("a session with a gate open is not closed", await listed(rig, x.id));
  await kill(rig, x.id);
  await answered;
});

await section("never", { auth: "single" }, { DRYDOCK_TICKET_RUN_LINGER_MS: "0" }, async (rig) => {
  const r = await begin(rig);
  await stopHook(r.id);
  await ended(r.run);
  await sleep(SETTLE_MS + 3000);
  check("with the wait at 0 a handed-back session is never closed", (await listed(rig, r.id)) && record(r.run).handed_back_at !== undefined);
});

await section("takeover", { auth: "single" }, { DRYDOCK_TICKET_RUN_LINGER_MS: "1000", DRYDOCK_TICKET_RUN_QUIET_MS: String(QUIET_MS) }, async (rig) => {
  const before = await begin(rig);
  await takeOver(rig, before.id);
  await stopHook(before.id);
  const after = await begin(rig);
  await stopHook(after.id);
  await ended(after.run);
  await takeOver(rig, after.id);
  await sleep(QUIET_MS + SETTLE_MS + 1000);
  check("taken over before its hand-back, it is never closed", await listed(rig, before.id));
  none("nor ended by its turns or the quiet limit", before);
  check("taken over after it, it is never closed", await listed(rig, after.id));
  rig = await crash(rig);
  await stopHook(before.id);
  await sleep(QUIET_MS + SETTLE_MS + 1000);
  check("after a restart too", (await listed(rig, before.id)) && (await listed(rig, after.id)));
  none("and nothing has been said of it", before);
  await kill(rig, before.id);
  await ended(before.run);
  one("its ending is reported when the session ends", before, "stopped");
  await kill(rig, after.id);
  await sleep(1500);
  one("and one already reported is not changed", after, "finished");
});

await section("quiet", { auth: "single" }, { DRYDOCK_TICKET_RUN_QUIET_MS: String(QUIET_MS) }, async (rig) => {
  const dropped = await begin(rig);
  const left = await begin(rig);
  await stopHook(left.id, { background_tasks: [{ id: "t", type: "shell", status: "running" }] });
  const gated = await begin(rig);
  const gate = rig.c.gate(gated.id, "Bash", { command: "ls" });
  const drawing = await begin(rig);
  await cli(drawing.id, { draw: 400 });
  const cron = await begin(rig);
  const wake = { session_crons: [{ id: "c", schedule: "* * * * *", recurring: true }] };
  await stopHook(cron.id, wake);
  await sleep(2000);
  none("a repeating wake-up holds the run at first", cron);
  await ended(dropped.run, QUIET_MS + 5000);
  one("a run whose Stop was lost goes quiet and is failed", dropped, "failed", /quiet/);
  await ended(left.run);
  one("one with a background task left behind is finished", left, "finished", /quiet/);
  for (let i = 0; i < 4; i++) {
    await callTool(cron.id).catch(() => "");
    await stopHook(cron.id, wake);
    await sleep(2000);
  }
  await ended(cron.run);
  one("and past the limit a repeating wake-up does not hold it", cron, "finished");
  none("an open gate does not trip the limit", gated);
  none("nor does a long turn that keeps drawing", drawing);
  await kill(rig, gated.id);
  await gate;
});

await section("answered", { auth: "single" }, { DRYDOCK_TICKET_RUN_QUIET_MS: String(QUIET_MS) }, async (rig) => {
  // Waited for: a Stop sent before the gate is up would be cleared by its hook.
  const raised = async (id: string): Promise<string> => {
    const requestId = await until(() => openGate(rig.c, id), 15_000);
    if (!requestId) throw new Error("no gate was raised");
    return requestId;
  };
  /** Hold the open gate for `ms`, allow it, and say when. */
  const answer = async (id: string, ms: number): Promise<number> => {
    await raised(id);
    await sleep(ms);
    const requestId = await raised(id);
    const at = Date.now();
    await rig.c.call("POST", `/api/sessions/${id}/permission`, rig.c.owner, { requestId, decision: "allow" });
    return at;
  };
  // Nothing moves after the answer, so the limit does apply: but from then.
  const fromTheAnswer = async (label: string, r: Started, at: number): Promise<void> => {
    await ended(r.run, QUIET_MS + 5000);
    const after = (ends(r.run)[0]?.at ?? at) - at;
    check(label, after >= QUIET_MS - 500, `${after}ms after the answer, ${shown(r.run)}`);
  };

  let r = await begin(rig);
  let asked = ask(r.id);
  let at = await answer(r.id, QUIET_MS + 1500);
  await asked;
  await fromTheAnswer("a gate answered after the quiet limit: the limit counts from the answer", r, at);

  r = await begin(rig);
  asked = ask(r.id);
  await raised(r.id);
  rig = await crash(rig);
  at = await answer(r.id, QUIET_MS + 1500);
  await asked;
  await fromTheAnswer("and so with a restart while it was open", r, at);

  // A turn that ended under an open gate: a background subagent's question.
  for (const [what, held, draw] of [
    ["the settle time counts from the answer", SETTLE_MS + 1500, 0],
    ["and so does the limit for a terminal that keeps drawing", BUSY_MS + 1500, 400],
  ] as const) {
    r = await begin(rig);
    asked = ask(r.id);
    await raised(r.id);
    await stopHook(r.id);
    if (draw) await cli(r.id, { draw });
    await answer(r.id, held);
    await asked;
    await sleep(800);
    none(what, r);
    if (draw) await cli(r.id, { draw: 0 });
    await ended(r.run);
    one(`${what}: then it is handed back`, r, "finished");
  }
});

await section("stuck", { auth: "single" }, { DRYDOCK_TICKET_RUN_LINGER_MS: "1000" }, async (rig) => {
  const r = await begin(rig);
  const left = Number(await cli(r.id, { leave: true }));
  const alive = (): boolean => file(`/proc/${left}/cmdline`).startsWith("sleep");
  try {
    fs.writeFileSync(NOKILL, "");
    await stopHook(r.id);
    await ended(r.run);
    const gaveUp = await until(
      () => file(`${VERIFY}/daemon.log`).split("\n").some((l) => l.includes("could not stop a ticket run") && l.includes(r.run)),
      20_000,
    );
    check("a close that cannot stop everything says so", Boolean(gaveUp) && alive() && !(await listed(rig, r.id)));
    fs.rmSync(NOKILL);
    check("and it is tried again, without a restart, until nothing is left", Boolean(await until(() => !alive(), 20_000)));
    one("the run still says finished, reported once", r, "finished");
  } finally {
    if (alive()) process.kill(left, "SIGKILL");
  }
});

await section("quiet-off", { auth: "single" }, {}, async (rig) => {
  const r = await begin(rig);
  await sleep(QUIET_MS + 2000);
  none("with the quiet limit at 0 it never applies", r);
});

await section("delivery", { auth: "single" }, { DRYDOCK_TICKET_RUN_DONE_HOLD_MS: "20000" }, async (rig) => {
  // The tracker away while the session ends.
  let r = await begin(rig);
  await until(() => of(r.run, "patch").length, 8000);
  trackerDown = true;
  await cli(r.id, { exit: 0 });
  await sleep(5000);
  trackerDown = false;
  await ended(r.run, 20_000);
  await until(() => seen.some((s) => s.what === "done" && s.body.session_ref === r.id && s.status === 200), 20_000);
  const accepted = ends(r.run).find((e) => e.status === 200);
  const done = seen.find((s) => s.what === "done" && s.body.session_ref === r.id);
  check(
    "through an outage the ending is accepted before `done` is sent",
    Boolean(accepted && done && accepted.at <= done.at) && runs.get(r.run)!.outcome === "finished",
    `${shown(r.run)} done=${done ? done.at - (accepted?.at ?? 0) : "never"} ${runs.get(r.run)!.outcome}`,
  );

  // A restart between the ending and the report.
  r = await begin(rig);
  await until(() => of(r.run, "patch").length, 8000);
  trackerDown = true;
  await stopHook(r.id);
  await until(() => outcomeOf(r.run), 8000);
  await cli(r.id, { exit: 0 });
  await sleep(500);
  await down(rig);
  trackerDown = false;
  seen = [];
  rig = await up(rig);
  await ended(r.run);
  one("an ending written before a restart is sent after it, once", r, "finished");
  check("and ahead of any `done`", runs.get(r.run)!.outcome === "finished", runs.get(r.run)!.outcome);
  rig = await crash(rig);
  await sleep(2000);
  check("a further restart does not send it again", ends(r.run).length === 1, shown(r.run));

  // The answers that settle it.
  for (const [status, what] of [[403, "a 403 is final"], [404, "a 404 is final"], [409, "run_ended settles it"]] as const) {
    r = await begin(rig);
    await until(() => of(r.run, "patch").length, 8000);
    endStatus = status;
    await stopHook(r.id);
    await until(() => ends(r.run).length, 8000);
    await sleep(2000);
    check(what, ends(r.run).length === 1 && record(r.run).end_settled !== undefined, shown(r.run));
    endStatus = undefined;
    await kill(rig, r.id);
  }
  r = await begin(rig);
  await until(() => of(r.run, "patch").length, 8000);
  endStatus = 500;
  await stopHook(r.id);
  await until(() => ends(r.run).length >= 3, 12_000);
  endStatus = undefined;
  await ended(r.run);
  check(
    "a 500 is tried again until it lands",
    ends(r.run).filter((e) => e.status === 200).length === 1 && ends(r.run).length >= 4,
    shown(r.run),
  );
});

await section("past-hold", { auth: "single" }, { DRYDOCK_TICKET_RUN_DONE_HOLD_MS: "1000", DRYDOCK_PRESENCE_DONE_RETRY_MS: "1000" }, async (rig) => {
  const r = await begin(rig);
  const other = await begin(rig);
  await until(() => of(r.run, "patch").length && of(other.run, "patch").length, 8000);
  trackerDown = true;
  await cli(r.id, { exit: 0 });
  await cli(other.id, { exit: 0 });
  await sleep(8000);
  check("with the tracker down past the hold, `done` was tried", seen.some((s) => s.what === "done"));
  await down(rig);
  trackerDown = false;
  rig = await up(rig);
  await ended(r.run);
  await ended(other.run);
  for (const [what, x] of [["and the ending still arrives, after a restart", r], ["for each run", other]] as const) {
    const taken = ends(x.run).filter((e) => e.status === 200);
    check(what, taken.length === 1 && taken[0].body.outcome === "finished", shown(x.run));
  }
});

await section("no-presence", { auth: "single" }, { DRYDOCK_PRESENCE_HEARTBEAT_MS: "0" }, async (rig) => {
  const r = await begin(rig);
  await stopHook(r.id);
  await ended(r.run);
  one("with presence reporting off the ending is still sent", r, "finished");
});

await section("restart", { auth: "single" }, { DRYDOCK_TICKET_RUN_LINGER_MS: "8000" }, async (rig) => {
  // The turn written, the daemon gone before it counted.
  let r = await begin(rig);
  await stopHook(r.id);
  check("the end of a turn is written at once", Boolean(record(r.run).turn), JSON.stringify(record(r.run)));
  rig = await crash(rig);
  await ended(r.run);
  one("so a restart does not lose it", r, "finished");

  // The wait is not reset by a restart.
  const at = Number(record(r.run).handed_back_at);
  await sleep(5000);
  rig = await crash(rig);
  await closed(rig, r.id);
  const took = Date.now() - at;
  check("a restart does not reset the wait", took > 7000 && took < 12_500, `${took}ms after the hand-back`);

  // Ended while the daemon was down, and one whose supervisor vanished.
  const exits = await begin(rig);
  const vanishes = await begin(rig);
  await until(() => of(vanishes.run, "patch").length, 8000);
  await down(rig);
  await cli(exits.id, { exit: 0 });
  for (const pid of fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    const argv = file(`/proc/${pid}/cmdline`);
    if (argv.includes("supervisor/main") && argv.includes(`${VERIFY}/`) && argv.includes(`${vanishes.id}.json`)) {
      process.kill(Number(pid), "SIGKILL");
    }
  }
  await sleep(500);
  rig = await up(rig);
  await ended(exits.run);
  await ended(vanishes.run);
  one("a session that ended while the daemon was down ends its run", exits, "finished");
  one("one whose supervisor vanished is failed", vanishes, "failed", /vanished|exit/);
  check("and its agent is gone", !agentAlive(vanishes.id));

  // A restart in the middle of a close, by an agent that won't stop.
  r = await begin(rig);
  await cli(r.id, { deaf: true });
  fs.writeFileSync(NOKILL, "");
  await stopHook(r.id);
  await ended(r.run);
  await until(() => record(r.run).closing === true, 15_000);
  const stuck = await takeOver(rig, r.id);
  check("a session being closed cannot be taken over", stuck.status === 409 || !(await listed(rig, r.id)), stuck.raw);
  await down(rig);
  const began = Date.now();
  rig = await up(rig);
  check("an agent that won't stop does not keep a restarted daemon from listening", Date.now() - began < 8000, `${Date.now() - began}ms`);
  fs.rmSync(NOKILL);
  await closed(rig, r.id, 30_000);
  check("and it is stopped once it can be", !agentAlive(r.id));
  await sleep(1500);
  one("the run still says finished, reported once", r, "finished");
  check("and the handoff does not say stopped", !/- Outcome: stopped/.test(handoffOf(r.id)), handoffOf(r.id).split("\n")[2]);
});

if (!DATABASE_URL) skip("session history after a close", "set DRY106_DATABASE_URL");
else
  await section("history", { auth: "single", db: true }, { DRYDOCK_TICKET_RUN_LINGER_MS: "1000" }, async (rig) => {
    const r = await begin(rig);
    await stopHook(r.id);
    await ended(r.run);
    await closed(rig, r.id);
    let row: Record<string, unknown> | undefined;
    await until(async () => {
      const got = await rig.c.call("GET", "/api/sessions/history", rig.c.owner);
      row = ((got.json.sessions ?? []) as Record<string, unknown>[]).find((s) => s.id === r.id);
      return row?.endReason;
    }, 8000);
    check("history says the closed session finished", row?.endReason === "finished", JSON.stringify(row)?.slice(0, 200));
  });

await section("defaults", { auth: "single" }, {}, async () => {
  const out = execFileSync(
    "node",
    ["--import", "tsx", "-e", 'import("./src/config.ts").then((m) => console.log(JSON.stringify((m.CONFIG ?? m.default.CONFIG).ticketRuns)))'],
    {
      cwd: path.join(ROOT, "daemon"),
      encoding: "utf8",
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_"))), HOME },
    },
  );
  const t = JSON.parse(out) as Record<string, number>;
  check(
    "shipped: close after 30 minutes, quiet after 2 hours, settle 10s or 15 minutes, hold 10 minutes",
    t.lingerMs === 30 * 60 * 1000 && t.quietMs === 2 * 60 * 60 * 1000 && t.settleMs === 10 * 1000 && t.busySettleMs === 15 * 60 * 1000 && t.doneHoldMs === 10 * 60 * 1000,
    out,
  );
});

tracker.close();
tracker.closeAllConnections();
reap();
endStandIns();
console.log(`\n${tally.passes} passed, ${tally.failures} failed, ${tally.skipped} skipped  (rig: ${VERIFY})`);
process.exit(tally.failures ? 1 : 0);
