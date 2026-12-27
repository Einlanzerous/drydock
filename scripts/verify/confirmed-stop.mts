// DRY-127: a session the daemon gives up on leaves no process behind, and one
// that is only slow to start is not given up on.
//
// Real supervisors listen within milliseconds, so a preload holds their
// `listen` for as long as a flag file exists. The agent is a stand-in `claude`
// that ignores hang-up and terminate and starts three processes of its own: a
// plain child, one in its own session, and one with an empty environment.
// Endings are read where they arrive, at a stand-in Switchyard, which notes
// what was still running when each one did.
//
// RIG — nothing to start by hand, Linux only, no real CLI or tracker:
//   (cd daemon && node --import tsx ../scripts/verify/confirmed-stop.mts)
// Daemon on :4730 (PORT), a second one and the stub tracker on the two ports
// after it; it refuses to start if any of them is taken. About two minutes. The code under test signals processes, so while changing it run this
// where /proc holds nothing else; the README has the container command.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>.
// The README lists the measured counts.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4730);
/** An unpatched daemon has no knob and takes its own 15 s. */
const READY_MS = 1500;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let passes = 0;
const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d && !ok ? ` — ${d}` : ""}`);
  if (ok) passes++;
  else failures++;
};

/** The sessions of the section now running, to explain it by if it fails. */
let current: string[] = [];
let failedBefore = 0;

/** Ends one section and starts the next. A failed one prints what was logged. */
function section(title?: string): void {
  if (failures > failedBefore) {
    for (const file of fs.readdirSync(VERIFY).filter((f) => /^daemon-\d+\.log$/.test(f))) {
      for (const line of fs.readFileSync(`${VERIFY}/${file}`, "utf8").split("\n")) {
        if (current.some((id) => line.includes(id.slice(0, 12)))) console.log(`    ${file}: ${line}`);
      }
    }
  }
  failedBefore = failures;
  current = [];
  if (title) console.log(`\n${title}`);
}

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
const OTHER = `${VERIFY}/other-sessions/`;
const HOLD = `${VERIFY}/hold`;
const RAN = `${VERIFY}/ran/`;
const RUNS = `${VERIFY}/runs`;
/** While it exists the daemon cannot signal anything, so no stop is confirmed. */
const NOKILL = `${VERIFY}/nokill`;
/** How many of the daemon's listings of /proc are still to throw; -1 is all. */
const BLIND = `${VERIFY}/blind`;
for (const dir of ["bin", "tmp", "cwd", "ran", "runs"]) fs.mkdirSync(`${VERIFY}/${dir}`);

fs.writeFileSync(
  `${VERIFY}/hold.mjs`,
  `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
if (process.argv[1]?.includes("supervisor/main")) {
  const { listen, emit } = net.Server.prototype;
  const clients = new Set();
  let server;
  net.Server.prototype.listen = function (...args) {
    server = this;
    const go = () => fs.existsSync(${JSON.stringify(HOLD)}) ? setTimeout(go, 20) : listen.apply(this, args);
    go();
    return this;
  };
  net.Server.prototype.emit = function (name, ...args) {
    if (name === "connection") clients.add(args[0]);
    return emit.call(this, name, ...args);
  };
  // Alive, holding its PTY, and nobody can reach it.
  const deaf = ${JSON.stringify(VERIFY)} + "/deaf-" + path.basename(process.argv.at(-1), ".json");
  const watch = setInterval(() => {
    if (!fs.existsSync(deaf)) return;
    clearInterval(watch);
    server.close();
    for (const socket of clients) socket.destroy();
  }, 20);
  watch.unref();
} else {
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    if ((signal === "SIGTERM" || signal === "SIGKILL") && fs.existsSync(${JSON.stringify(NOKILL)})) {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    }
    return kill(pid, signal);
  };
  const readdir = fs.readdirSync;
  fs.readdirSync = (...args) => {
    const blind = ${JSON.stringify(BLIND)};
    const left = args[0] === "/proc" && fs.existsSync(blind) ? Number(fs.readFileSync(blind, "utf8")) : 0;
    if (!left) return readdir(...args);
    fs.writeFileSync(blind, String(left - 1));
    throw Object.assign(new Error("injected EIO"), { code: "EIO" });
  };
  syncBuiltinESMExports();
}
`,
);

fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/bin/sh
trap '' HUP TERM
sleep 600 & a=$!
setsid sleep 600 & b=$!
env -i sleep 600 & c=$!
echo "$$ $a $b $c" > "${RAN}$DRYDOCK_SESSION_ID.tmp"
mv "${RAN}$DRYDOCK_SESSION_ID.tmp" "${RAN}$DRYDOCK_SESSION_ID"
while :; do wait; sleep 1; done
`,
  { mode: 0o755 },
);

const clean = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")),
);
const daemons = new Set<ChildProcess>();
const logs = new Map<ChildProcess, string>();
let launches = 0;

async function launch(opts: {
  port?: number;
  sessions?: string;
  readyMs?: number;
  env?: Record<string, string>;
  /** Called once the daemon is reconciling, before it is listening. */
  during?: () => Promise<void>;
} = {}): Promise<ChildProcess> {
  const port = opts.port ?? PORT;
  const logFile = `${VERIFY}/daemon-${++launches}.log`;
  const child = spawnChild("node", ["--import", `${VERIFY}/hold.mjs`, "--import", "tsx", "src/index.ts"], {
    cwd: path.join(ROOT, "daemon"),
    env: {
      ...clean,
      PATH: `${VERIFY}/bin:${process.env.PATH}`,
      TMPDIR: `${VERIFY}/tmp`,
      DRYDOCK_PORT: String(port),
      DRYDOCK_HOST: "127.0.0.1",
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: opts.sessions ?? SESSIONS,
      DRYDOCK_STATE_FILE: `${VERIFY}/state-${port}.json`,
      DRYDOCK_LOG_FILE: logFile,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
      // Long unless running out of time is the thing under test: a busy machine
      // can take seconds to start a session that has to succeed (DRY-143).
      DRYDOCK_SPAWN_READY_MS: String(opts.readyMs ?? 30 * 1000),
      ...opts.env,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  daemons.add(child);
  logs.set(child, logFile);
  const answering = (): Promise<boolean> =>
    fetch(`http://127.0.0.1:${port}/healthz`).then(() => true, () => false);
  if (opts.during) {
    await until(() => logged(child, "reconciling sessions"), 15_000);
    await opts.during();
  }
  await until(async () => child.exitCode !== null || (await answering()), 40_000);
  if (child.exitCode !== null || !(await answering())) throw new Error(`daemon on :${port} never came up — see ${logFile}`);
  return child;
}

const logged = (daemon: ChildProcess, text: string): boolean => {
  try {
    return fs.readFileSync(logs.get(daemon)!, "utf8").includes(text);
  } catch {
    return false;
  }
};

async function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill(signal);
    await gone;
  }
  daemons.delete(child);
}

function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2] !== "Z";
  } catch {
    return false;
  }
}

/** This run's supervisors only: the node exe AND our own dir in argv. */
function supervisors(match = VERIFY): number[] {
  return fs.readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).map(Number).filter((pid) => {
    try {
      if (!fs.readlinkSync(`/proc/${pid}/exe`).includes("node")) return false;
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      return argv.includes("supervisor/main") && argv.includes(VERIFY) && argv.includes(match);
    } catch {
      return false;
    }
  });
}

interface Session {
  id: string;
  dir: string;
  supervisor: number;
  agent: number;
  child: number;
  detached: number;
  bare: number;
}

/** Every process a stand-in agent has reported, for the cleanup. */
const started = new Set<number>();
const seen = new Set<string>();

/** The next session whose agent has got going. */
async function arrived(dir = SESSIONS): Promise<Session> {
  let id = "";
  await until(() => {
    id = fs.readdirSync(RAN).find((f) => !f.endsWith(".tmp") && !seen.has(f)) ?? "";
    return id !== "";
  }, 15_000);
  if (!id) throw new Error("no agent started");
  seen.add(id);
  current.push(id);
  const [agent, child, detached, bare] = fs.readFileSync(RAN + id, "utf8").trim().split(" ").map(Number);
  for (const pid of [agent, child, detached, bare]) started.add(pid);
  const [supervisor] = supervisors(`${dir}${id}.json`);
  // `setsid` and `env` exec in place; give them a moment to have done it.
  await sleep(100);
  return { id, dir, supervisor, agent, child, detached, bare };
}

async function request(port = PORT, extra: Record<string, unknown> = {}): Promise<{ status: number; body: SpawnResponse & { error?: string } }> {
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "claude", cwd: `${VERIFY}/cwd`, worktree: false, ...extra }),
  });
  return { status: res.status, body: (await res.json()) as SpawnResponse & { error?: string } };
}

async function session(port = PORT, dir = SESSIONS): Promise<Session> {
  const res = await request(port);
  if (res.status !== 201) throw new Error(`spawn answered ${res.status}: ${res.body.error}`);
  return arrived(dir);
}

const listed = async (port = PORT): Promise<string[]> =>
  ((await (await fetch(`http://127.0.0.1:${port}/api/sessions`)).json()) as SessionsResponse).sessions.map((s) => s.id);

const filesOf = (s: Session): string[] =>
  fs.readdirSync(s.dir).filter((f) => f.startsWith(s.id.slice(0, 12))).map((f) => f.replace(/^[^.]*\./, "")).sort();

const PARTS = ["supervisor", "agent", "child", "detached", "bare"] as const;
const running = (s: Session): string[] => PARTS.filter((p) => alive(s[p]));

function allGone(name: string, s: Session): void {
  check(`${name}: supervisor gone`, !alive(s.supervisor));
  check(`${name}: agent gone`, !alive(s.agent));
  check(`${name}: what the agent started is gone`, ![s.child, s.detached, s.bare].some(alive), running(s).join(" "));
  check(`${name}: index files gone`, filesOf(s).length === 0, filesOf(s).join(" "));
}
function untouched(name: string, s: Session, parts: readonly (typeof PARTS)[number][] = PARTS): void {
  check(`${name}: still running`, parts.every((p) => alive(s[p])), `left: ${running(s).join(" ") || "nothing"}`);
}

/** Put a session's processes down between cases, whatever the daemon did. */
function reap(s: Session): void {
  for (const p of PARTS) if (s[p] && alive(s[p])) process.kill(s[p], "SIGKILL");
}

// --- what was announced ------------------------------------------------------

interface Heard {
  ticket: string;
  what: "comment" | "done";
  /** Of that ticket's session, when this arrived. */
  running: string[];
}
const heard: Heard[] = [];
const sessionOf = new Map<string, Session>();

const stub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const [, ticket, what] = /^\/v1\/tickets\/([^/]+)\/?(\w*)$/.exec(req.url ?? "") ?? [];
    const session = sessionOf.get(ticket);
    const done = what === "presence" && (JSON.parse(raw) as { state: string }).state === "done";
    if (session && req.method === "POST" && (what === "comments" || done)) {
      heard.push({ ticket, what: done ? "done" : "comment", running: running(session) });
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
  });
});

const tracker = {
  DRYDOCK_TRACKER: "switchyard",
  DRYDOCK_SWITCHYARD_URL: `http://127.0.0.1:${PORT + 2}`,
  DRYDOCK_SWITCHYARD_TOKEN: "stub",
};

let tickets = 200;

/** An unattended run on a ticket of its own, so its ending has somewhere to go. */
async function run(): Promise<Session & { ticket: string }> {
  const ticket = `DRY-${++tickets}`;
  const res = await request(PORT, { ticket, autonomous: true, acceptGates: true });
  if (res.status !== 201) throw new Error(`spawn answered ${res.status}: ${res.body.error}`);
  const s = { ...(await arrived()), ticket };
  sessionOf.set(ticket, s);
  return s;
}

const info = async (id: string): Promise<SessionInfo | undefined> =>
  ((await (await fetch(`http://127.0.0.1:${PORT}/api/sessions`)).json()) as SessionsResponse).sessions.find((s) => s.id === id);

/** Waits for the daemon to call it over, and says what was running just then. */
async function ending(s: Session): Promise<{ info?: SessionInfo; running: string[] }> {
  let found: SessionInfo | undefined;
  await until(async () => (found = await info(s.id))?.status === "exited", 15_000);
  return { info: found, running: running(s) };
}

const count = (ticket: string, what: Heard["what"]): number =>
  heard.filter((h) => h.ticket === ticket && h.what === what).length;
const handoffs = (ticket: string): number =>
  fs.readdirSync(RUNS).filter((f) => f.startsWith(`${ticket}-`)).length;
const counts = (ticket: string): string =>
  `${handoffs(ticket)} handoff, ${count(ticket, "comment")} comment, ${count(ticket, "done")} done`;
const announced = (name: string, ticket: string, comments = 1): void =>
  check(`${name}: announced exactly once`,
    handoffs(ticket) === 1 && count(ticket, "comment") === comments && count(ticket, "done") === 1, counts(ticket));
const heardTooSoon = (ticket: string): string[] => heard.filter((h) => h.ticket === ticket).flatMap((h) => h.running);

// --- the stop, on processes of its own ----------------------------------------

type Stop = typeof import("../../daemon/src/supervisor/stop.js").confirmedStop;

/** A process that belongs to `id` by its environment, deaf to SIGTERM. */
function deafProcess(id: string): number {
  const child = spawnChild("sh", ["-c", "trap '' HUP TERM; exec sleep 600"], {
    env: { PATH: process.env.PATH, DRYDOCK_SESSION_ID: id },
    stdio: "ignore",
    detached: true,
  });
  started.add(child.pid!);
  return child.pid!;
}

/** As a daemon that is swapped out or suspended: nothing runs, timers included. */
const stall = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const nodeFs = createRequire(import.meta.url)("node:fs") as { readdirSync: (...args: unknown[]) => unknown };
const readdir = nodeFs.readdirSync;

/** Runs `during` with each listing of /proc passed through `look`. */
async function listing<T>(look: (names: string[]) => string[], during: () => Promise<T>): Promise<T> {
  nodeFs.readdirSync = (...args) => (args[0] === "/proc" ? look(readdir(...args) as string[]) : readdir(...args));
  syncBuiltinESMExports();
  try {
    return await during();
  } finally {
    nodeFs.readdirSync = readdir;
    syncBuiltinESMExports();
  }
}

/** Runs `during` with every signal it sends noted, and refused if `refuse`. */
async function signals<T>(
  refuse: boolean,
  during: () => Promise<T>,
  sent: (signal: string) => void = () => {},
): Promise<T> {
  const kill = process.kill;
  process.kill = (pid: number, signal?: string | number): true => {
    if (signal === "SIGTERM" || signal === "SIGKILL") {
      sent(signal);
      if (refuse) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    }
    return kill.call(process, pid, signal);
  };
  try {
    return await during();
  } finally {
    process.kill = kill;
  }
}

async function stalls(confirmedStop: Stop): Promise<void> {
  const id = randomUUID();
  const pid = deafProcess(id);
  await sleep(100);
  const sent: string[] = [];
  const late = await signals(false, () => confirmedStop(id), (signal) => {
    if (!sent.length) setTimeout(stall, 0, 6 * 1000);
    sent.push(signal);
  });
  check("stalled past its deadline, it still sends SIGKILL", sent.includes("SIGKILL"), sent.join(" "));
  check("and reports the process gone once it is", late.gone && !alive(pid), JSON.stringify(late));

  let looks = 0;
  const empty = await listing(
    (names) => {
      if (looks++ === 0) stall(6 * 1000);
      return names;
    },
    () => confirmedStop(randomUUID()),
  );
  check("a first look that ends past the deadline reports no survivors", empty.gone, JSON.stringify(empty));
}

/** Nothing can be signalled; the answer must come all the same. */
async function bounds(confirmedStop: Stop): Promise<void> {
  const budget = { graceMs: 200, killWaitMs: 500 };
  const hidden = new Set<string>();
  let looks = 0;
  let id = "";
  const cases: [string, (names: string[]) => string[]][] = [
    ["a process that cannot be killed", (names) => names],
    ["one seen on every other look", (names) => (looks++ % 2 ? names.filter((n) => !hidden.has(n)) : names)],
    ["new ones on every look", (names) => [...names, String(deafProcess(id))]],
  ];
  for (const [name, look] of cases) {
    id = randomUUID();
    const pid = deafProcess(id);
    hidden.add(String(pid));
    await sleep(100);
    const before = Date.now();
    const answer = await signals(true, () =>
      listing(look, () => Promise.race([confirmedStop(id, budget), sleep(8 * 1000).then(() => undefined)])),
    );
    const took = Date.now() - before;
    check(`${name}: it names what is left`,
      !!answer && !answer.gone && answer.reason === "survivors" && answer.survivors.length > 0, JSON.stringify(answer));
    check(`${name}: and answers within its bounds`, took >= 700 && took < 5 * 1000, `${took} ms`);
    for (const p of started) {
      // A dead one's pid may have been handed on, to a process we cannot read.
      try {
        if (alive(p) && fs.readFileSync(`/proc/${p}/environ`, "utf8").includes(id)) process.kill(p, "SIGKILL");
      } catch {
        /* not ours */
      }
    }
  }
}

/** A look at /proc that throws (DRY-143): tried again, and never read as empty. */
async function failedLooks(confirmedStop: Stop): Promise<void> {
  const budget = { graceMs: 200, killWaitMs: 500 };
  const unreadable = (): never => {
    throw Object.assign(new Error("injected EIO"), { code: "EIO" });
  };
  /** Fails the listings `when` picks, counted from 0. */
  const failing = async (
    target: string,
    when: (look: number) => boolean,
  ): Promise<{ answer: Awaited<ReturnType<Stop>> | undefined; took: number }> => {
    let looks = 0;
    const before = Date.now();
    const answer = await listing(
      (names) => (when(looks++) ? unreadable() : names),
      () => Promise.race([confirmedStop(target, budget), sleep(8 * 1000).then(() => undefined)]),
    );
    return { answer, took: Date.now() - before };
  };

  let id = randomUUID();
  let pid = deafProcess(id);
  await sleep(100);
  const once = await failing(id, (look) => look === 0);
  check("one look fails: the process is still stopped", !!once.answer?.gone && !alive(pid), JSON.stringify(once.answer));

  const between = await failing(randomUUID(), (look) => look === 1);
  check("one look fails after an empty one: the answer is still gone", !!between.answer?.gone, JSON.stringify(between.answer));

  // Six seconds is past every deadline; `stalled` ends in a throw.
  const stalled: [string, number[], number][] = [
    ["a failed look that ends past the deadline, and another after it", [0, 1], 0],
    ["a look fails, one works, then one stalls and fails", [0, 2], 2],
    ["a look fails, then the next stalls and fails", [0, 1], 1],
    ["a look fails, one works, then one stalls and fails, and so does the next", [0, 2, 3], 2],
  ];
  for (const [name, fail, slow] of stalled) {
    const own = randomUUID();
    const child = deafProcess(own);
    await sleep(100);
    let looks = 0;
    const late = await listing(
      (names) => {
        const look = looks++;
        if (look === slow) stall(6 * 1000);
        return fail.includes(look) ? unreadable() : names;
      },
      () => confirmedStop(own),
    );
    check(`${name}: still stopped`, late.gone && !alive(child), JSON.stringify(late));
  }

  id = randomUUID();
  pid = deafProcess(id);
  await sleep(100);
  const { answer: unkilled, took: spent } = await signals(true, () => failing(id, (look) => look % 2 === 1));
  check("looks alternate failed and finding it, and it cannot be killed: it names what is left",
    !!unkilled && !unkilled.gone && unkilled.survivors.includes(pid), JSON.stringify(unkilled));
  check("looks alternate failed and finding it: and answers within its bounds", spent >= 700 && spent < 5 * 1000, `${spent} ms`);
  process.kill(pid, "SIGKILL");

  const cases: [string, (look: number) => boolean][] = [
    ["every look fails", () => true],
    ["looks alternate empty and failed", (look) => look % 2 === 1],
  ];
  for (const [name, when] of cases) {
    const { answer, took } = await failing(randomUUID(), when);
    check(`${name}: never gone, and says it could not check`,
      !!answer && !answer.gone && /could not check: .*injected EIO \(after \d+ ms, [1-9]\d* failed looks\)/.test(answer.detail), JSON.stringify(answer));
    check(`${name}: and answers within its bounds`, took >= 700 && took < 5 * 1000, `${took} ms`);
  }
}

// --- the checks ---------------------------------------------------------------

try {
  for (const port of [PORT, PORT + 1, PORT + 2]) {
    const taken = await new Promise<boolean>((resolve) => {
      const probe = net.connect(port, "127.0.0.1");
      probe.once("connect", () => resolve(true)).once("error", () => resolve(false));
      probe.once("close", () => probe.destroy());
      setTimeout(() => probe.destroy(), 1000).unref();
    });
    if (taken) throw new Error(`something already listens on :${port}`);
  }

  section("1. a spawn that times out");
  let daemon = await launch({ readyMs: 8 * 1000 });
  const bystander = await session();
  fs.writeFileSync(HOLD, "");
  const pending = request();
  const slow = await arrived();
  check("it started an agent before giving up", alive(slow.agent) && alive(slow.supervisor));
  const answer = await pending;
  check("answered as a failed spawn", answer.status === 500 && /did not bind/.test(answer.body.error ?? ""), answer.body.error ?? String(answer.status));
  allGone("timed out", slow);
  untouched("another session of the same daemon", bystander);
  fs.rmSync(HOLD);
  reap(slow);

  section("2. restarted while a supervisor was still starting");
  await stop(daemon);
  daemon = await launch();
  fs.writeFileSync(HOLD, "");
  void request().catch(() => {});
  const starting = await arrived();
  await stop(daemon, "SIGKILL");
  daemon = await launch({
    readyMs: 20_000,
    during: async () => {
      await sleep(700);
      fs.rmSync(HOLD);
    },
  });
  check("adopted once it listened", (await listed()).includes(starting.id));
  untouched("adopted", starting);
  check("its index entry is kept", filesOf(starting).includes("json"), filesOf(starting).join(" "));
  reap(starting);

  section("3. restarted, and it never listens");
  fs.writeFileSync(HOLD, "");
  void request().catch(() => {});
  const stuck = await arrived();
  await stop(daemon, "SIGKILL");
  daemon = await launch({ readyMs: READY_MS });
  check("not adopted", !(await listed()).includes(stuck.id));
  allGone("never listened", stuck);
  fs.rmSync(HOLD);
  reap(stuck);

  section("4. the supervisor is dead and the agent is not");
  await stop(daemon);
  daemon = await launch();
  const orphan = await session();
  // A daemon started from inside that session, with a session of its own.
  const nested = await launch({ port: PORT + 1, sessions: OTHER, env: { DRYDOCK_SESSION_ID: orphan.id } });
  const theirs = await session(PORT + 1, OTHER);
  await stop(daemon);
  process.kill(orphan.supervisor, "SIGKILL");
  await sleep(300);
  check("the agent ignored the hang-up", alive(orphan.agent));
  daemon = await launch();
  allGone("orphaned", orphan);
  untouched("another daemon's session, under the same DRYDOCK_SESSION_ID", theirs);
  // The second daemon itself carries the dead session's id and names no other,
  // so it went with the rest. Its session is its own, and is there for it.
  await stop(nested);
  const again = await launch({ port: PORT + 1, sessions: OTHER });
  check("and its daemon, restarted, adopts it", (await listed(PORT + 1)).includes(theirs.id));
  untouched("this daemon's other session", bystander);
  reap(orphan);
  reap(theirs);
  await stop(again);

  section("5. running, but its socket is gone");
  const lost = await session();
  await stop(daemon);
  fs.unlinkSync(`${lost.dir}${lost.id.slice(0, 12)}.sock`);
  daemon = await launch();
  untouched("unreachable after it had listened", lost);
  check("its index entry is kept", filesOf(lost).includes("json"), filesOf(lost).join(" "));
  reap(lost);

  section("6. the function itself");
  const module_ = path.join(ROOT, "daemon/src/supervisor/stop.ts");
  if (!fs.existsSync(module_)) {
    check("there is a confirmed stop to call", false);
  } else {
    for (const k of Object.keys(process.env)) if (k.startsWith("DRYDOCK_")) delete process.env[k];
    process.env.DRYDOCK_SESSIONS_DIR = SESSIONS;
    // It logs a failed look, by default into the dev daemon's own file.
    process.env.DRYDOCK_LOG_FILE = `${VERIFY}/in-process.log`;
    const { confirmedStop } = (await import(pathToFileURL(module_).href)) as typeof import("../../daemon/src/supervisor/stop.js");

    const nobody = await confirmedStop(randomUUID());
    check("nothing to stop is gone", nobody.gone && nobody.signalled.length === 0);
    const junk = await confirmedStop("");
    check("an empty id is refused", !junk.gone && junk.reason === "refused" && junk.signalled.length === 0);

    const own = randomUUID();
    process.env.DRYDOCK_SESSION_ID = own;
    const self = await confirmedStop(own);
    delete process.env.DRYDOCK_SESSION_ID;
    check("the session this process runs in is refused", !self.gone && self.reason === "refused");

    const elsewhere = await launch({ port: PORT + 1, sessions: OTHER });
    const foreign = await session(PORT + 1, OTHER);
    const refused = await confirmedStop(foreign.id);
    check("a supervisor recording elsewhere is refused", !refused.gone && refused.reason === "refused" && refused.signalled.length === 0);
    untouched("refused", foreign);
    reap(foreign);
    await stop(elsewhere);

    const mine = await session();
    // No daemon to see the ending and tidy up after it.
    await stop(daemon);
    // Raced, so a stop with no bound fails here rather than hanging the run.
    const left = await signals(true, () =>
      Promise.race([confirmedStop(mine.id, { graceMs: 200, killWaitMs: 500 }), sleep(8 * 1000).then(() => undefined)]),
    );
    check("out of time, it names what is left",
      !!left && !left.gone && left.reason === "survivors" && left.survivors.includes(mine.agent), JSON.stringify(left) ?? "no answer");
    const before = Date.now();
    const done = await confirmedStop(mine.id, { graceMs: 500, killWaitMs: 2000 });
    const took = Date.now() - before;
    check("gone, past an ignored SIGTERM", done.gone && running(mine).length === 0, JSON.stringify(done));
    check("within its bounds", took >= 500 && took < 2500, `${took} ms`);
    check("the files are the caller's to remove", filesOf(mine).includes("json"));
    reap(mine);
    await stalls(confirmedStop);
    await bounds(confirmedStop);
    await failedLooks(confirmedStop);
  }
  reap(bystander);

  section("7. the supervisor is killed while the daemon is up");
  await new Promise<void>((resolve) => stub.listen(PORT + 2, "127.0.0.1", resolve));
  daemon = await launch({ env: tracker });
  const killed = await run();
  process.kill(killed.supervisor, "SIGKILL");
  const over = await ending(killed);
  check("ended as failed", over.info?.status === "exited" && over.info.exitCode === -1);
  check("nothing of it running when it was called over", over.running.length === 0, over.running.join(" "));
  await until(() => count(killed.ticket, "comment") > 0 && count(killed.ticket, "done") > 0);
  await sleep(500);
  announced("killed", killed.ticket);
  check("nothing of it running when the tracker heard", heardTooSoon(killed.ticket).length === 0, heardTooSoon(killed.ticket).join(" "));
  allGone("killed under a live daemon", killed);
  reap(killed);

  section("8. the same with an exit record: it ended by itself");
  const ended = await run();
  fs.writeFileSync(`${SESSIONS}${ended.id}.exit.json`, JSON.stringify({ protocol: 1, exitCode: 0, endedAt: Date.now() }));
  process.kill(ended.supervisor, "SIGKILL");
  const quiet = await ending(ended);
  check("ended with the recorded code", quiet.info?.exitCode === 0, String(quiet.info?.exitCode));
  await sleep(3000);
  untouched("what it left behind", ended, ["agent", "child", "detached", "bare"]);
  check("its index files are gone", filesOf(ended).length === 0, filesOf(ended).join(" "));
  reap(ended);

  section("9. a kill request while it is being stopped");
  const pressed = await run();
  process.kill(pressed.supervisor, "SIGKILL");
  await sleep(700);
  check("still listed as running meanwhile", (await info(pressed.id))?.status === "running");
  await fetch(`http://127.0.0.1:${PORT}/api/sessions/${pressed.id}/kill`, { method: "POST" });
  await until(() => count(pressed.ticket, "done") > 0, 15_000);
  await sleep(1000);
  // A run somebody stopped gets no comment.
  announced("stopped by hand", pressed.ticket, 0);
  check("nothing of it running when the tracker heard", heardTooSoon(pressed.ticket).length === 0, heardTooSoon(pressed.ticket).join(" "));
  allGone("stopped by hand", pressed);
  reap(pressed);

  section("10. the daemon is shut down while it is being stopped");
  const cut = await run();
  process.kill(cut.supervisor, "SIGKILL");
  await sleep(700);
  await stop(daemon);
  check("nothing announced, index kept", handoffs(cut.ticket) === 0 && count(cut.ticket, "done") === 0 && filesOf(cut).includes("json"), counts(cut.ticket));
  daemon = await launch({ env: tracker });
  await sleep(500);
  check("the next boot says nothing either", handoffs(cut.ticket) === 0 && heard.every((h) => h.ticket !== cut.ticket), counts(cut.ticket));
  allGone("finished at boot", cut);
  reap(cut);

  for (const deaf of [false, true]) {
    section(deaf ? "12. running but unreachable, and it cannot be stopped" : "11. it cannot be stopped");
    const s = await run();
    fs.writeFileSync(NOKILL, "");
    if (deaf) fs.writeFileSync(`${VERIFY}/deaf-${s.id}`, "");
    else process.kill(s.supervisor, "SIGKILL");
    const failed = await ending(s);
    check("ended as failed all the same", failed.info?.status === "exited" && failed.info.exitCode === -1);
    await until(() => count(s.ticket, "done") > 0 && count(s.ticket, "comment") > 0);
    announced("unstopped", s.ticket);
    check("index files kept", filesOf(s).includes("json"), filesOf(s).join(" "));
    check("the pid is logged", new RegExp(`could not be confirmed stopped.*pid [0-9, ]*${s.agent}`).test(fs.readFileSync(logs.get(daemon)!, "utf8")));
    await stop(daemon);
    daemon = await launch({ env: tracker });
    await sleep(500);
    check("a boot that cannot stop it either keeps the files", filesOf(s).includes("json") && alive(s.agent), filesOf(s).join(" "));
    check("and does not adopt it", !(await listed()).includes(s.id));
    await stop(daemon);
    fs.rmSync(NOKILL);
    daemon = await launch({ env: tracker });
    await sleep(1500);
    allGone("the next boot that can", s);
    announced("after two boots", s.ticket);
    reap(s);
  }

  section("13. running but unreachable while the daemon is up");
  const mute = await run();
  fs.writeFileSync(`${VERIFY}/deaf-${mute.id}`, "");
  const dropped = await ending(mute);
  check("ended as failed", dropped.info?.status === "exited" && dropped.info.exitCode === -1);
  check("nothing of it running when it was called over", dropped.running.length === 0, dropped.running.join(" "));
  await until(() => count(mute.ticket, "comment") > 0 && count(mute.ticket, "done") > 0);
  announced("unreachable", mute.ticket);
  allGone("unreachable under a live daemon", mute);
  reap(mute);
  await stop(daemon);

  section("14. restarted, and looks at /proc fail");
  /** A daemon and sessions of this case's own, so no other's leftovers look. */
  const blindDir = (n: number): string => `${VERIFY}/blind-sessions-${n}/`;
  for (const [n, fails] of [[1, 3], [2, -1]]) {
    const dir = blindDir(n);
    daemon = await launch({ sessions: dir });
    fs.writeFileSync(HOLD, "");
    void request().catch(() => {});
    const s = await arrived(dir);
    await stop(daemon, "SIGKILL");
    fs.writeFileSync(BLIND, String(fails));
    if (fails > 0) {
      daemon = await launch({ sessions: dir, readyMs: READY_MS });
      allGone("never listened, a few looks fail", s);
      fs.rmSync(HOLD);
    } else {
      daemon = await launch({
        sessions: dir,
        readyMs: 20_000,
        // Well past the second or so the looks themselves take, or a daemon
        // that stopped waiting would still find the socket.
        during: async () => {
          await sleep(4 * 1000);
          fs.rmSync(HOLD);
        },
      });
      check("still starting, every look fails: waited for and adopted", (await listed()).includes(s.id));
      untouched("starting, unseen", s);
    }
    fs.rmSync(BLIND);
    await stop(daemon);
    reap(s);
  }
  for (const [n, fails] of [[3, 3], [4, -1]]) {
    const dir = blindDir(n);
    daemon = await launch({ sessions: dir });
    const s = await session(PORT, dir);
    await stop(daemon);
    fs.unlinkSync(`${dir}${s.id.slice(0, 12)}.sock`);
    fs.writeFileSync(BLIND, String(fails));
    daemon = await launch({ sessions: dir });
    const name = `had listened, ${fails > 0 ? "a few looks fail" : "every look fails"}`;
    untouched(name, s);
    check(`${name}: its index entry is kept`, filesOf(s).includes("json"), filesOf(s).join(" "));
    const line = fails > 0
      ? `cannot be reached — leaving it id=${s.id} supervisorPid=${s.supervisor}`
      : `cannot tell whether a supervisor is running — leaving the session id=${s.id}`;
    check(`${name}: and says why it was left`, logged(daemon, line));
    fs.rmSync(BLIND);
    await stop(daemon);
    reap(s);
  }
  const dir = blindDir(5);
  daemon = await launch({ sessions: dir });
  const unseen = await session(PORT, dir);
  await stop(daemon);
  process.kill(unseen.supervisor, "SIGKILL");
  await sleep(300);
  fs.writeFileSync(BLIND, "3");
  daemon = await launch({ sessions: dir });
  allGone("supervisor dead, a few looks fail", unseen);
  fs.rmSync(BLIND);
  reap(unseen);
  await stop(daemon);
} catch (err) {
  console.error(err);
  failures++;
} finally {
  if (fs.existsSync(HOLD)) fs.rmSync(HOLD);
  if (fs.existsSync(NOKILL)) fs.rmSync(NOKILL);
  if (fs.existsSync(BLIND)) fs.rmSync(BLIND);
  stub.closeAllConnections();
  stub.close();
  for (const daemon of daemons) await stop(daemon, "SIGKILL");
  for (const pid of supervisors()) process.kill(pid, "SIGKILL");
  for (const pid of started) {
    // Only if it is still one of ours: the pid may have been handed on.
    try {
      if (fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").startsWith("sleep\x00600") && alive(pid)) process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  section();
  // A failure keeps the daemons' and supervisors' logs; KEEP=1 keeps everything.
  if (failures && !process.env.KEEP) {
    for (const entry of fs.readdirSync(VERIFY, { recursive: true, withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.name.endsWith(".log")) fs.rmSync(path.join(entry.parentPath, entry.name));
    }
  }
  if (failures) console.log(`kept ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
