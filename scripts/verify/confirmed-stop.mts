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
// after it. About a minute. The code under test signals processes, so while changing it run this
// where /proc holds nothing else; the README has the container command.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>.
// The README lists the measured counts.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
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
for (const dir of ["bin", "tmp", "cwd", "ran", "runs"]) fs.mkdirSync(`${VERIFY}/${dir}`);

fs.writeFileSync(
  `${VERIFY}/hold.mjs`,
  `import fs from "node:fs";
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
      DRYDOCK_SPAWN_READY_MS: String(opts.readyMs ?? READY_MS),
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

// --- the checks -------------------------------------------------------------

try {
  console.log("\n1. a spawn that times out");
  let daemon = await launch();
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

  console.log("\n2. restarted while a supervisor was still starting");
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

  console.log("\n3. restarted, and it never listens");
  fs.writeFileSync(HOLD, "");
  void request().catch(() => {});
  const stuck = await arrived();
  await stop(daemon, "SIGKILL");
  daemon = await launch();
  check("not adopted", !(await listed()).includes(stuck.id));
  allGone("never listened", stuck);
  fs.rmSync(HOLD);
  reap(stuck);

  console.log("\n4. the supervisor is dead and the agent is not");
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

  console.log("\n5. running, but its socket is gone");
  const lost = await session();
  await stop(daemon);
  fs.unlinkSync(`${lost.dir}${lost.id.slice(0, 12)}.sock`);
  daemon = await launch();
  untouched("unreachable after it had listened", lost);
  check("its index entry is kept", filesOf(lost).includes("json"), filesOf(lost).join(" "));
  reap(lost);

  console.log("\n6. the function itself");
  const module_ = path.join(ROOT, "daemon/src/supervisor/stop.ts");
  if (!fs.existsSync(module_)) {
    check("there is a confirmed stop to call", false);
  } else {
    for (const k of Object.keys(process.env)) if (k.startsWith("DRYDOCK_")) delete process.env[k];
    process.env.DRYDOCK_SESSIONS_DIR = SESSIONS;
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
    const left = await confirmedStop(mine.id, { graceMs: 0, killWaitMs: 0 });
    check("out of time, it names what is left", !left.gone && left.reason === "survivors" && left.survivors.includes(mine.agent), JSON.stringify(left));
    const before = Date.now();
    const done = await confirmedStop(mine.id, { graceMs: 500, killWaitMs: 2000 });
    const took = Date.now() - before;
    check("gone, past an ignored SIGTERM", done.gone && running(mine).length === 0, JSON.stringify(done));
    check("within its bounds", took >= 500 && took < 2500, `${took} ms`);
    check("the files are the caller's to remove", filesOf(mine).includes("json"));
    reap(mine);
  }
  reap(bystander);

  console.log("\n7. the supervisor is killed while the daemon is up");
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

  console.log("\n8. the same with an exit record: it ended by itself");
  const ended = await run();
  fs.writeFileSync(`${SESSIONS}${ended.id}.exit.json`, JSON.stringify({ protocol: 1, exitCode: 0, endedAt: Date.now() }));
  process.kill(ended.supervisor, "SIGKILL");
  const quiet = await ending(ended);
  check("ended with the recorded code", quiet.info?.exitCode === 0, String(quiet.info?.exitCode));
  await sleep(3000);
  untouched("what it left behind", ended, ["agent", "child", "detached", "bare"]);
  check("its index files are gone", filesOf(ended).length === 0, filesOf(ended).join(" "));
  reap(ended);

  console.log("\n9. a kill request while it is being stopped");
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

  console.log("\n10. the daemon is shut down while it is being stopped");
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
    console.log(deaf
      ? "\n12. running but unreachable, and it cannot be stopped"
      : "\n11. it cannot be stopped");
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

  console.log("\n13. running but unreachable while the daemon is up");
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
} catch (err) {
  console.error(err);
  failures++;
} finally {
  if (fs.existsSync(HOLD)) fs.rmSync(HOLD);
  if (fs.existsSync(NOKILL)) fs.rmSync(NOKILL);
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
  if (failures && process.env.KEEP) console.log(`kept ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
