// DRY-124: a hook fired while its session is still being spawned is answered.
//
// The agent's process starts before the daemon registers its session, so its
// first hooks used to get 404 (the gates) or be dropped in silence (the rest).
// Real timing hits that a few times in a hundred, so nothing here relies on it:
// a preload holds the supervisor's `listen` (the spawn cannot finish) while the
// stand-in `claude` runs the real hook commands out of the settings it was
// handed. A `curl` shim traces each one, which is how the status of the quiet
// hooks is read, and when a request is known to have left.
//
// RIG — nothing to start by hand, Linux only, no real CLI or tracker:
//   (cd daemon && node --import tsx ../scripts/verify/early-hooks.mts)
// Daemon on :4700 (PORT), stub tracker on the port after it. About ten seconds.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>.
// The README lists the measured counts.
import { type ChildProcess, execFileSync, spawn as spawnChild } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4700);
const STUB = PORT + 1;
const API = `http://127.0.0.1:${PORT}`;
const PASSWORD = randomBytes(16).toString("hex");
const BRIEF = "brief-only-the-tracker-has";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let passes = 0;
const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d && !ok ? ` — ${d}` : ""}`);
  if (ok) passes++;
  else failures++;
};

async function until(fn: () => boolean | Promise<boolean>, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await sleep(25);
  }
}

// --- rig --------------------------------------------------------------------

const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
const SESSIONS = `${VERIFY}/sessions/`;
const LOG = `${VERIFY}/daemon.log`;
const HOLD = `${VERIFY}/hold/`;
const RAN = `${VERIFY}/ran/`;
for (const dir of ["bin", "tmp", "cwd", "hold", "ran"]) fs.mkdirSync(`${VERIFY}/${dir}`);
const CURL = execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim();

// Loaded into the daemon and, through its execArgv, into every supervisor; it
// acts only in the latter. `hold/listen` keeps the socket unbound. `hold/attach`
// leaves connections unanswered, and notes the second (the first is the probe).
fs.writeFileSync(
  `${VERIFY}/hold.mjs`,
  `import fs from "node:fs";
import net from "node:net";
if (process.argv[1]?.includes("supervisor/main")) {
  const held = (what) => fs.existsSync(${JSON.stringify(HOLD)} + what);
  const when = (what, go) => (held(what) ? setTimeout(when, 20, what, go) : go());
  const { listen, emit } = net.Server.prototype;
  net.Server.prototype.listen = function (...args) {
    when("listen", () => listen.apply(this, args));
    return this;
  };
  let connections = 0;
  net.Server.prototype.emit = function (name, ...args) {
    if (name !== "connection" || !held("attach")) return emit.call(this, name, ...args);
    if (++connections === 2) fs.writeFileSync(${JSON.stringify(HOLD)} + "dialled", "");
    when("attach", () => emit.call(this, name, ...args));
    return true;
  };
}
`,
);

fs.writeFileSync(`${VERIFY}/bin/curl`, `#!/bin/sh\nexec \${HOOK_ESCAPE:+env -u DRYDOCK_SESSION_ID} ${CURL} --trace-ascii "$HOOK_TRACE" "$@"\n`, { mode: 0o755 });

// Runs the named hook first thing, then stays until told to leave. Detached and
// deaf to SIGHUP, so a hook outlives its agent and its supervisor.
//
// A failed spawn now stops every process it can trace to the session (DRY-127),
// the hook included. `--stub-escape` starts it untraceably, orphaned and with no
// DRYDOCK_SESSION_ID at exec, so there is still somebody to read the answer.
fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
process.on("SIGHUP", () => {});
const argv = process.argv.slice(2);
const route = argv.find((a) => a.startsWith("--stub-hook=")).split("=")[1];
const dir = ${JSON.stringify(RAN)} + process.env.DRYDOCK_SESSION_ID;
fs.mkdirSync(dir);
const settings = JSON.parse(fs.readFileSync(argv[argv.indexOf("--settings") + 1], "utf8"));
const command = Object.values(settings.hooks).flat().flatMap((e) => e.hooks).map((h) => h.command)
  .find((c) => c.includes("/hook/" + route + '"'));
const escape = argv.includes("--stub-escape");
const env = { ...process.env, HOOK_TRACE: dir + "/trace" };
let script = command + "\\n: > " + dir + "/done";
if (escape) {
  script = "export DRYDOCK_SESSION_ID=" + env.DRYDOCK_SESSION_ID + "\\n" + script;
  delete env.DRYDOCK_SESSION_ID;
  env.HOOK_ESCAPE = "1";
}
const child = spawn("sh", escape ? ["-c", 'exec 3<&0; sh -c "$0" <&3 &', script] : ["-c", script], {
  detached: true,
  stdio: ["pipe", fs.openSync(dir + "/out", "w"), "ignore"],
  env,
});
child.stdin.end(JSON.stringify({ tool_name: route === "permissionrequest" ? "mcp__x__y" : "Bash",
  tool_input: { command: "echo hi" }, tool_use_id: "toolu_1", permission_mode: "default",
  session_id: "agent-" + process.env.DRYDOCK_SESSION_ID }));
child.unref();
fs.writeFileSync(dir + "/agent", JSON.stringify({ pid: process.pid, supervisor: process.ppid, key: process.env.DRYDOCK_SESSION_KEY }));
setInterval(() => fs.existsSync(dir + "/exit") && process.exit(0), 20);
setTimeout(() => process.exit(0), 120000);
`,
  { mode: 0o755 },
);

const reports: string[] = [];
const stub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (req.url?.endsWith("/presence")) reports.push(raw);
    res.writeHead(200, { "Content-Type": "application/json" });
    const ticket = /^\/v1\/tickets\/(DRY-\d+)$/.exec(req.url ?? "")?.[1];
    res.end(JSON.stringify(ticket ? { key: ticket, title: BRIEF, description: BRIEF, comments: [] } : { items: [] }));
  });
});

let daemon: ChildProcess | undefined;
let token = "";
const events: string[] = [];
const stream = new AbortController();

const auth = (): Record<string, string> => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
const answering = (): Promise<boolean> => fetch(`${API}/healthz`).then(() => true, () => false);

async function start(): Promise<void> {
  if (await answering()) throw new Error(`something already answers on :${PORT}`);
  await new Promise<void>((resolve) => stub.listen(STUB, "127.0.0.1", resolve));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")));
  daemon = spawnChild("node", ["--import", "tsx", "--import", `${VERIFY}/hold.mjs`, "src/index.ts"], {
    cwd: path.join(ROOT, "daemon"),
    env: {
      ...clean,
      // Empty rather than absent, or a checkout's `.env` fills them in.
      DRYDOCK_DATABASE_URL: "",
      DRYDOCK_MULTI_USER: "",
      DRYDOCK_AUTH_PASSWORD_HASH: "",
      // Auth on, or no session key is checked at all.
      DRYDOCK_AUTH_PASSWORD: PASSWORD,
      PATH: `${VERIFY}/bin:${process.env.PATH}`,
      TMPDIR: `${VERIFY}/tmp`,
      DRYDOCK_PORT: String(PORT),
      DRYDOCK_HOST: "127.0.0.1",
      DRYDOCK_TRACKER: "switchyard",
      DRYDOCK_SWITCHYARD_URL: `http://127.0.0.1:${STUB}`,
      DRYDOCK_SWITCHYARD_TOKEN: "stub",
      DRYDOCK_SESSIONS_DIR: SESSIONS,
      DRYDOCK_STATE_FILE: `${VERIFY}/state.json`,
      DRYDOCK_LOG_FILE: LOG,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
    },
    stdio: "ignore",
  });
  if (!(await until(async () => daemon!.exitCode !== null || (await answering()), 20_000)) || daemon.exitCode !== null) {
    throw new Error(`daemon on :${PORT} never came up — see ${LOG}`);
  }
  const login = await fetch(`${API}/api/auth/login`, { method: "POST", headers: auth(), body: JSON.stringify({ password: PASSWORD }) });
  token = ((await login.json()) as { token: string }).token;
  const feed = await fetch(`${API}/api/events`, { headers: auth(), signal: stream.signal });
  void (async () => {
    let buffered = "";
    const decoder = new TextDecoder();
    for await (const chunk of feed.body!) {
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop()!;
      events.push(...lines.filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)));
    }
  })().catch(() => {});
}

/** This run's supervisors only: the node exe AND our sessions dir in argv. */
function reap(): void {
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (!fs.readlinkSync(`/proc/${pid}/exe`).includes("node")) continue;
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      // The stand-in agents too: they ignore the hangup their supervisor's death sends.
      if ((argv.includes("supervisor/main") || argv.includes(`${VERIFY}/bin/claude`)) && argv.includes(VERIFY)) {
        process.kill(Number(pid), "SIGKILL");
      }
    } catch {
      /* gone, or not ours to read */
    }
  }
}

// --- one held spawn ---------------------------------------------------------

interface Held {
  id: string;
  dir: string;
  agent: { pid: number; supervisor: number; key: string };
  /** The POST that is still waiting for the spawn: its status, then the id. */
  spawned: Promise<{ status: number; id?: string }>;
}

const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const status = (dir: string): number | undefined => {
  const line = /^0000: HTTP\/1\.1 (\d{3})/m.exec(read(`${dir}/trace`));
  return line ? Number(line[1]) : undefined;
};

async function hold(
  what: "listen" | "attach",
  route: string,
  extra: Record<string, unknown> = {},
  flags: string[] = [],
): Promise<Held> {
  for (const f of fs.readdirSync(HOLD)) fs.rmSync(HOLD + f);
  fs.writeFileSync(HOLD + what, "");
  const before = new Set(fs.readdirSync(RAN));
  const spawned = fetch(`${API}/api/sessions`, {
    method: "POST",
    headers: auth(),
    body: JSON.stringify({ command: "claude", cwd: `${VERIFY}/cwd`, worktree: false, args: [`--stub-hook=${route}`, ...flags], ...extra }),
  }).then(async (res) => ({ status: res.status, id: ((await res.json()) as Partial<SpawnResponse>).session?.id }));
  let id = "";
  const up = await until(() => {
    id = fs.readdirSync(RAN).find((d) => !before.has(d)) ?? "";
    return !!id && read(`${RAN}${id}/trace`).includes("=> Send data") && !!read(`${RAN}${id}/agent`);
  }, 10_000);
  if (!up) throw new Error(`the ${route} hook was never sent`);
  // Sent is not yet read; loopback needs far less than this.
  await sleep(300);
  return { id, dir: `${RAN}${id}`, agent: JSON.parse(read(`${RAN}${id}/agent`)) as Held["agent"], spawned };
}

const release = (): void => fs.rmSync(HOLD + "listen", { force: true });

const listed = async (id: string): Promise<SessionInfo | undefined> => {
  const res = await fetch(`${API}/api/sessions`, { headers: auth() });
  return ((await res.json()) as SessionsResponse).sessions.find((s) => s.id === id);
};
const calls = async (id: string): Promise<{ id: string; state: string }[]> => {
  const res = await fetch(`${API}/api/sessions/${id}/tools`, { headers: auth() });
  return res.ok ? ((await res.json()) as { calls: { id: string; state: string }[] }).calls : [];
};
const gateOf = (id: string): string | undefined =>
  events.map((e) => JSON.parse(e)).find((e) => e.type === "gate-open" && e.sessionId === id)?.gate.requestId;

/** A hook by hand. `status` stays 0 until the daemon answers. */
function post(route: string, id: string, key: string, signal?: AbortSignal, method = "POST"): { status: number; done: Promise<void> } {
  const out = { status: 0, done: Promise.resolve() };
  out.done = fetch(`${API}/hook/${route}`, {
    method,
    signal,
    headers: { "Content-Type": "application/json", "X-Drydock-Session": id, "X-Drydock-Key": key },
    body: method === "GET" ? undefined : JSON.stringify({ tool_name: "Bash", tool_input: { command: "by hand" }, tool_use_id: "toolu_hand" }),
  }).then(async (res) => {
    out.status = res.status;
    await res.text();
  }, () => {});
  return out;
}

const kill = (id: string): Promise<unknown> => fetch(`${API}/api/sessions/${id}/kill`, { method: "POST", headers: auth() });

const ROUTES = ["pretooluse", "permissionrequest", "activity", "posttooluse", "stop", "sessionstart"];

try {
  await start();

  console.log("1. each hook route, fired while the spawn is held");
  for (const route of ROUTES) {
    const h = await hold("listen", route, { autonomous: true, acceptGates: true, ticket: "DRY-1", permissionMode: "manual" });
    check(`${route}: not answered while the spawn is held`, status(h.dir) === undefined, `HTTP ${status(h.dir)}`);
    const tools = await fetch(`${API}/api/sessions/${h.id}/tools`, { headers: auth() });
    check(`${route}: nothing shows the session yet`,
      !(await listed(h.id)) && tools.status === 404 && !events.some((e) => e.includes(h.id)) && !reports.some((r) => r.includes(h.id)));
    release();
    const spawned = await h.spawned;
    check(`${route}: the spawn succeeds`, spawned.status === 201 && spawned.id === h.id, `HTTP ${spawned.status}`);
    const isGate = route === "pretooluse" || route === "permissionrequest";
    if (isGate) {
      await until(() => !!gateOf(h.id));
      check(`${route}: raises a gate`, !!gateOf(h.id));
      await fetch(`${API}/api/sessions/${h.id}/permission`, {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ requestId: gateOf(h.id), decision: "allow" }),
      });
    }
    await until(() => fs.existsSync(`${h.dir}/done`));
    check(`${route}: answered 200`, status(h.dir) === 200, `HTTP ${status(h.dir)}`);
    const out = read(`${h.dir}/out`);
    if (route === "pretooluse") check(`${route}: the hook is told allow`, out.includes('"permissionDecision":"allow"'), out);
    if (route === "permissionrequest") check(`${route}: the hook is told allow`, out.includes('"behavior":"allow"'), out);
    if (route === "activity") check(`${route}: the call is recorded`, (await calls(h.id)).some((c) => c.id === "toolu_1"));
    if (route === "stop") check(`${route}: the session reads as your turn`, (await listed(h.id))?.idle === true);
    if (route === "sessionstart") check(`${route}: the ticket context arrives`, out.includes(BRIEF), out.slice(0, 80));
    await kill(h.id);
  }

  console.log("\n2. who waits and who does not");
  {
    const h = await hold("listen", "activity", { autonomous: true, acceptGates: true, ticket: "DRY-2" });
    const wrong = ["pretooluse", "permissionrequest", "posttooluse", "sessionstart"].map((r) => post(r, h.id, "not-the-key"));
    const quiet = ["activity", "stop"].map((r) => post(r, h.id, "not-the-key"));
    const get = post("sessionstart", h.id, h.agent.key, undefined, "GET");
    const nobody = randomUUID();
    const unknown = ["pretooluse", "permissionrequest", "posttooluse"].map((r) => post(r, nobody, "x"));
    const silent = ["activity", "stop", "sessionstart"].map((r) => post(r, nobody, "x"));
    await sleep(500);
    check("an unknown id is answered at once, beside a spawn",
      unknown.every((u) => u.status === 404) && silent.every((u) => u.status === 200),
      [...unknown, ...silent].map((u) => u.status).join(" "));
    check("a wrong key learns nothing while it waits", [...wrong, ...quiet].every((u) => u.status === 0),
      [...wrong, ...quiet].map((u) => u.status).join(" "));
    release();
    await h.spawned;
    await Promise.all([...wrong, ...quiet, get].map((u) => u.done));
    check("then a wrong key is refused", wrong.every((u) => u.status === 401), wrong.map((u) => u.status).join(" "));
    check("and changes nothing on the quiet routes",
      quiet.every((u) => u.status === 200) && !(await calls(h.id)).some((c) => c.id === "toolu_hand") && (await listed(h.id))?.idle === false);
    check("a GET sessionstart waits too", get.status === 200, `HTTP ${get.status}`);
    await kill(h.id);
  }

  console.log("\n3. a client that leaves while waiting");
  {
    const h = await hold("listen", "activity", { autonomous: true, acceptGates: true });
    const leaving = new AbortController();
    const gates = ["pretooluse", "permissionrequest"].map((r) => post(r, h.id, h.agent.key, leaving.signal));
    await sleep(300);
    leaving.abort();
    await sleep(300);
    release();
    await h.spawned;
    await Promise.all(gates.map((g) => g.done));
    await until(async () => (await calls(h.id)).filter((c) => c.state === "unanswered").length === 2, 3_000);
    const rows = (await calls(h.id)).filter((c) => c.state !== "ungated");
    check("its calls are recorded unanswered", rows.length === 2 && rows.every((c) => c.state === "unanswered"),
      rows.map((c) => c.state).join(" "));
    check("and no gate is left up", (await listed(h.id))?.pendingPermissions === 0);
    await kill(h.id);
  }

  console.log("\n4. an agent that has exited by the time the spawn is done");
  for (const route of ["pretooluse", "permissionrequest"]) {
    const h = await hold("attach", route);
    if (!(await until(() => fs.existsSync(HOLD + "dialled")))) throw new Error("the daemon never dialled");
    await sleep(100);
    // With the daemon stopped, Hello, Ready and Exit are all waiting for it when
    // it resumes, so the exit lands before the session is registered.
    daemon!.kill("SIGSTOP");
    fs.rmSync(HOLD + "attach");
    const supervisorLog = (): string =>
      read(`${SESSIONS}${fs.readdirSync(SESSIONS).find((f) => f.startsWith(h.id.slice(0, 12)) && f.endsWith(".log"))}`);
    await until(() => supervisorLog().includes("client attached"), 2_000);
    fs.writeFileSync(`${h.dir}/exit`, "");
    await until(() => !fs.existsSync(`/proc/${h.agent.supervisor}/cmdline`) || read(`/proc/${h.agent.supervisor}/cmdline`) === "", 2_000);
    daemon!.kill("SIGCONT");
    const spawned = await h.spawned;
    await until(() => fs.existsSync(`${h.dir}/done`), 3_000);
    check(`${route}: the spawn still answers, as exited`,
      spawned.status === 201 && (await listed(h.id))?.status === "exited", `HTTP ${spawned.status}`);
    check(`${route}: the hook is answered with no decision`,
      status(h.dir) === 200 && read(`${h.dir}/out`) === "{}", `HTTP ${status(h.dir)} ${read(`${h.dir}/out`)}`);
    check(`${route}: no gate is raised for a dead agent`,
      (await listed(h.id))?.pendingPermissions === 0 && !gateOf(h.id));
    await kill(h.id);
  }

  console.log("\n5. a spawn that fails");
  {
    const h = await hold("listen", "pretooluse", {}, ["--stub-escape"]);
    const quiet = post("activity", h.id, h.agent.key);
    await sleep(200);
    process.kill(h.agent.supervisor, "SIGKILL");
    const spawned = await h.spawned;
    check("the spawn is answered as failed", spawned.status === 500, `HTTP ${spawned.status}`);
    await until(() => fs.existsSync(`${h.dir}/done`) && quiet.status !== 0, 3_000);
    check("its waiting gate hook is released, 404", status(h.dir) === 404, `HTTP ${status(h.dir)}`);
    check("its waiting quiet hook is released", quiet.status === 200, `HTTP ${quiet.status}`);
    const late = post("pretooluse", h.id, h.agent.key);
    await sleep(500);
    check("a later hook for it does not wait", late.status === 404, `HTTP ${late.status}`);
    check("and it is listed nowhere", !(await listed(h.id)) && !events.some((e) => e.includes(h.id)));
  }

  console.log("\n6. the history row, when a released hook reports the agent's id");
  {
    // No database: a store whose insert is slow is the whole of the race.
    for (const key of Object.keys(process.env)) if (key.startsWith("DRYDOCK_")) delete process.env[key];
    process.env.DRYDOCK_LOG_FILE = `${VERIFY}/recorder.log`;
    const { SessionHistoryRecorder } = (await import(
      path.join(ROOT, "daemon/src/history.ts")
    )) as typeof import("../../daemon/src/history.js");
    const rows = new Map<string, string | null>();
    const recorder = new SessionHistoryRecorder(
      {
        start: async (_owner: string, row: { id: string }) => {
          await sleep(50);
          rows.set(row.id, null);
        },
        noteAgentSessionId: async (_owner: string, id: string, agent: string) => {
          if (rows.has(id)) rows.set(id, agent);
        },
        prune: async () => 0,
      } as unknown as ConstructorParameters<typeof SessionHistoryRecorder>[0],
      "local",
    );
    const session = { id: "s", historyStart: () => ({ id: "s" }) } as unknown as Parameters<typeof recorder.started>[0];
    recorder.started(session);
    recorder.noteAgentSessionId(session, "agent-id");
    await sleep(200);
    check("the id lands on the row", rows.get("s") === "agent-id", String(rows.get("s")));
  }
} finally {
  for (const f of fs.readdirSync(HOLD)) fs.rmSync(HOLD + f);
  stream.abort();
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const gone = new Promise((r) => daemon!.once("exit", r));
    daemon.kill("SIGCONT");
    daemon.kill();
    await gone;
  }
  reap();
  stub.closeAllConnections();
  stub.close();
  if (failures && process.env.KEEP) console.log(`kept ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
