// DRY-125: a daemon that boots while a supervisor is on its way out still writes
// that ending down, and one that meets a supervisor it cannot talk to still
// leaves its files alone.
//
// Real timing hits the window a few times in a hundred, so nothing here relies on
// it. Real supervisors are SIGSTOPped inside their last 250 ms and resumed once
// the booting daemon has dialled them. The other ways a connection can go, and
// every way a LIVE supervisor can answer badly, are stand-in sockets in this
// process beside a meta (and exit record) written by hand.
//
// RIG — nothing to start by hand, Linux only, and no real tracker is contacted:
//   (cd daemon && node --import tsx ../scripts/verify/boot-during-exit.mts)
// Daemon on :4710 (PORT), stub tracker on the port after it. About ten seconds.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>.
// The README lists the measured counts.
import { type ChildProcess, spawn as spawnChild, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Frame,
  PROTOCOL_VERSION,
  encodeFrame,
  encodeJsonFrame,
  socketName,
  type SessionMeta,
} from "../../daemon/src/supervisor/wire.js";
import type { Detail, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4710);
const STUB = PORT + 1;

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

// --- the stand-in tracker ---------------------------------------------------

const comments: { ticket: string; body: string }[] = [];
const reports: { session_ref: string; state: string }[] = [];

const stub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const [, ticket, what] = /^\/v1\/tickets\/([^/]+)\/?(\w*)$/.exec(req.url ?? "") ?? [];
    if (req.method === "POST" && what === "comments") comments.push({ ticket, body: raw });
    if (what === "presence") reports.push(JSON.parse(raw) as (typeof reports)[number]);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
  });
});

// --- rig --------------------------------------------------------------------

const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
const SESSIONS = `${VERIFY}/sessions/`;
const RUNS = `${VERIFY}/runs`;
const LOG = `${VERIFY}/daemon.log`;
const api = `http://127.0.0.1:${PORT}`;
for (const dir of ["bin", "tmp", "cwd", "runs", "sessions"]) fs.mkdirSync(`${VERIFY}/${dir}`);
// Says something only it could have, then leaves when told to.
fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/bin/sh\necho "said-by-$DRYDOCK_SESSION_ID"\nwhile [ ! -e "${VERIFY}/exit-$DRYDOCK_SESSION_ID" ]; do sleep 0.1; done\n`,
  { mode: 0o755 },
);

const daemons = new Set<ChildProcess>();

function launch(): ChildProcess {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")),
  );
  const child = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(ROOT, "daemon"),
    env: {
      ...clean,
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
      DRYDOCK_RUNS_ROOT: RUNS,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  daemons.add(child);
  return child;
}

const answering = (): Promise<boolean> => fetch(`${api}/healthz`).then(() => true, () => false);

async function up(child: ChildProcess): Promise<void> {
  if (!(await until(async () => child.exitCode !== null || (await answering()), 20_000)) || child.exitCode !== null) {
    throw new Error(`daemon on :${PORT} never came up — see ${LOG}`);
  }
}

async function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill(signal);
    await gone;
  }
  daemons.delete(child);
}

/** This run's supervisors only: the node exe AND our sessions dir in argv. */
function supervisors(match = VERIFY): number[] {
  return fs.readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).map(Number).filter((pid) => {
    try {
      if (!fs.readlinkSync(`/proc/${pid}/exe`).includes("node")) return false;
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      return argv.includes("supervisor/main") && argv.includes(VERIFY) && argv.includes(match);
    } catch {
      return false; // gone, or not ours to read
    }
  });
}

// --- sessions ---------------------------------------------------------------

async function spawnReal(ticket: string, autonomous: boolean): Promise<string> {
  const res = await fetch(`${api}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "claude", cwd: `${VERIFY}/cwd`, worktree: false, ticket, autonomous, acceptGates: autonomous }),
  });
  const id = ((await res.json()) as SpawnResponse).session?.id;
  if (!id) throw new Error("spawn failed");
  return id;
}

/**
 * Let a real supervisor's child exit, and freeze the supervisor between writing
 * its exit record and closing its socket. Returns its pid, for SIGCONT.
 */
async function freeze(id: string): Promise<number> {
  const [pid] = supervisors(`${SESSIONS}${id}.json`);
  if (!pid) throw new Error(`no supervisor for ${id}`);
  const record = `${SESSIONS}${id}.exit.json`;
  fs.writeFileSync(`${VERIFY}/exit-${id}`, "");
  const end = Date.now() + 5_000;
  for (;;) {
    try {
      JSON.parse(fs.readFileSync(record, "utf8"));
      break;
    } catch {
      if (Date.now() > end) throw new Error(`no exit record for ${id}`);
      await sleep(5);
    }
  }
  // Let it get from writing the record to waiting on its timer. Stopped any
  // sooner, the 250 ms has yet to start and the daemon is answered in full.
  await sleep(60);
  process.kill(pid, "SIGSTOP");
  if (!fs.existsSync(`${SESSIONS}${socketName(id)}`)) throw new Error(`too late to freeze ${id}`);
  return pid;
}

/** What a stand-in does to whoever dials it. */
type Manner =
  | "closes" // reads the Attach, then ends cleanly
  | "resets" // closes with the Attach unread
  | "slams" // closes on accept
  | "hello-closes" // gets as far as Hello
  | "mismatch"
  | "bad-frame"
  | "stalls";

interface Case {
  name: string;
  manner?: Manner; // none: no socket at all
  record?: "whole" | "half";
  /** Hello's pid: this process (alive) or one that has already gone. */
  alive?: boolean;
  handoff?: boolean;
}

interface Seeded extends Case {
  id: string;
  ticket: string;
  dials: number;
}

const DEAD_PID = spawnSync("true").pid;
const servers: net.Server[] = [];
let tickets = 100;

async function seed(c: Case): Promise<Seeded> {
  const id = randomUUID();
  const s: Seeded = { ...c, id, ticket: `DRY-${++tickets}`, dials: 0 };
  const meta: SessionMeta = {
    protocol: PROTOCOL_VERSION,
    id,
    createdAt: Date.now() - 60_000,
    command: "claude",
    args: [],
    exec: { file: "/bin/true", args: [] },
    cwd: `${VERIFY}/cwd`,
    title: c.name,
    cols: 80,
    rows: 24,
    ticket: s.ticket,
    autonomous: true,
    origin: "agent",
    permissionMode: "auto",
    env: {},
    ...(c.handoff ? { handoff: `${RUNS}/earlier.md` } : {}),
  };
  fs.writeFileSync(`${SESSIONS}${id}.json`, JSON.stringify(meta));
  fs.writeFileSync(`${SESSIONS}${id}.scrollback`, `said-by-${id}\r\n`);
  if (c.record) {
    const record = JSON.stringify({ protocol: PROTOCOL_VERSION, exitCode: 0, endedAt: Date.now() });
    fs.writeFileSync(`${SESSIONS}${id}.exit.json`, c.record === "half" ? record.slice(0, 9) : record);
  }
  if (!c.manner) return s;

  const hello = (protocol: number): Buffer =>
    encodeJsonFrame(Frame.Hello, {
      protocol,
      sessionId: id,
      pid: c.alive ? process.pid : DEAD_PID,
      childPid: DEAD_PID,
      startedAt: meta.createdAt,
      cols: 80,
      rows: 24,
    });
  // Paused where the Attach must stay unread: that is what makes a reset.
  const server = net.createServer({ pauseOnConnect: c.manner === "resets" }, (socket) => {
    s.dials++;
    socket.on("error", () => {});
    if (c.manner === "slams") return void socket.destroy();
    if (c.manner === "resets") return void setTimeout(() => socket.destroy(), 100);
    socket.once("data", () => {
      if (c.manner === "closes") socket.end();
      if (c.manner === "hello-closes") socket.end(hello(PROTOCOL_VERSION));
      if (c.manner === "mismatch") socket.write(Buffer.concat([hello(99), encodeFrame(Frame.Ready)]));
      if (c.manner === "bad-frame") socket.write(Buffer.alloc(5, 0xff));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(`${SESSIONS}${socketName(id)}`, resolve));
  return s;
}

// --- reading what arrived ---------------------------------------------------

const filesOf = (id: string): string[] =>
  fs.readdirSync(SESSIONS).filter((f) => f.startsWith(id.slice(0, 12))).map((f) => f.replace(/^[^.]*\./, "")).sort();
const done = (id: string): boolean => reports.some((r) => r.session_ref === id && r.state === "done");
const commentsOn = (ticket: string): string[] => comments.filter((c) => c.ticket === ticket).map((c) => c.body);
/** The handoff for this ticket, if it holds what only that session printed. */
const handoff = (ticket: string, id: string): string | undefined =>
  fs.readdirSync(RUNS).find((f) => f.startsWith(`${ticket}-`) && fs.readFileSync(`${RUNS}/${f}`, "utf8").includes(`said-by-${id}`));
const logged = (id: string, text: string): boolean =>
  fs.readFileSync(LOG, "utf8").split("\n").some((l) => l.includes(id) && l.includes(text));

function wrote(name: string, ticket: string, id: string): void {
  const file = handoff(ticket, id);
  check(`${name}: handoff written from its transcript`, file !== undefined);
  check(`${name}: comment on the ticket, pointing at it`,
    file !== undefined && commentsOn(ticket).length === 1 && commentsOn(ticket)[0].includes(file),
    `${commentsOn(ticket).length} comments`);
}
function cleared(name: string, id: string): void {
  check(`${name}: reported done`, done(id));
  check(`${name}: index files gone`, filesOf(id).length === 0, filesOf(id).join(" "));
}

// --- the checks -------------------------------------------------------------

const ENDED: Case[] = [
  { name: "closed mid-handshake", manner: "closes", record: "whole" },
  { name: "reset mid-handshake", manner: "resets", record: "whole" },
  { name: "slammed on accept", manner: "slams", record: "whole" },
  { name: "closed after Hello", manner: "hello-closes", record: "whole" },
  { name: "reset, handoff already written", manner: "resets", record: "whole", handoff: true },
];

const KEPT: Case[] = [
  // Alive, merely dropped us: no record, so nothing says the child is over.
  { name: "live, closed on us", manner: "closes" },
  { name: "live, reset us", manner: "resets" },
  { name: "live, slammed the door", manner: "slams" },
  { name: "live, closed after Hello", manner: "hello-closes", alive: true },
  { name: "live, another protocol", manner: "mismatch" },
  { name: "live, bad frame", manner: "bad-frame" },
  { name: "live, silent", manner: "stalls" },
  // Answering badly is left alone even where a record would seem to excuse it.
  { name: "another protocol beside a record", manner: "mismatch", record: "whole" },
  { name: "bad frame beside a record", manner: "bad-frame", record: "whole" },
  { name: "silent beside a record", manner: "stalls", record: "whole" },
  { name: "reset beside half a record", manner: "resets", record: "half" },
];

const frozen: number[] = [];
try {
  if (await answering()) throw new Error(`something already answers on :${PORT}`);
  await new Promise<void>((resolve) => stub.listen(STUB, "127.0.0.1", resolve));

  let daemon = launch();
  await up(daemon);
  const real = [
    { name: "real unattended run", ticket: "DRY-1", autonomous: true },
    { name: "second real unattended run", ticket: "DRY-2", autonomous: true },
    { name: "real supervised session", ticket: "DRY-3", autonomous: false },
    { name: "real session still running", ticket: "DRY-4", autonomous: true },
  ];
  const ids: string[] = [];
  for (const r of real) ids.push(await spawnReal(r.ticket, r.autonomous));
  const [one, two, supervised, running] = ids;
  await until(() => ids.every((id) => reports.some((r) => r.session_ref === id)));
  await stop(daemon);

  const ended: Seeded[] = [];
  for (const c of ENDED) ended.push(await seed(c));
  const kept: Seeded[] = [];
  for (const c of KEPT) kept.push(await seed(c));
  const gone = await seed({ name: "no socket, no record" });
  const before = new Map(kept.map((k) => [k.id, filesOf(k.id).join(" ")]));
  for (const id of [one, two, supervised]) frozen.push(await freeze(id));

  daemon = launch();
  if (!(await until(() => fs.readFileSync(LOG, "utf8").includes("reconciling sessions"), 15_000))) {
    throw new Error("the second daemon never reconciled");
  }
  await sleep(500); // every socket is dialled at once; the stall holds boot open for 5 s
  for (const pid of frozen.splice(0)) process.kill(pid, "SIGCONT");
  await up(daemon);
  const all = [one, two, supervised, ...ended.map((s) => s.id)];
  await until(() => all.every(done));
  await sleep(500);

  console.log("\n1. real supervisors, met on their way out");
  check("met as ended, on the first boot",
    [one, two, supervised].every((id) => logged(id, "session ended while the daemon was down")));
  wrote(real[0].name, "DRY-1", one);
  cleared(real[0].name, one);
  wrote(real[1].name, "DRY-2", two);
  cleared(real[1].name, two);
  cleared(real[2].name, supervised);

  console.log("\n2. every way a connection drops, beside an exit record");
  for (const s of ended) {
    if (s.handoff) check(`${s.name}: no second comment`, commentsOn(s.ticket).length === 0);
    else wrote(s.name, s.ticket, s.id);
    cleared(s.name, s.id);
  }

  console.log("\n3. supervisors that must be left alone");
  const listed = ((await (await fetch(`${api}/api/sessions`)).json()) as SessionsResponse).sessions.map((s) => s.id);
  for (const k of kept) {
    check(`${k.name}: files untouched`, filesOf(k.id).join(" ") === before.get(k.id),
      `${before.get(k.id)} → ${filesOf(k.id).join(" ")}`);
    check(`${k.name}: nothing announced`,
      !done(k.id) && commentsOn(k.ticket).length === 0 && handoff(k.ticket, k.id) === undefined && !listed.includes(k.id));
  }
  const rude = kept.find((k) => k.alive)!;
  check("a handshake given up on is not dialled again", rude.dials === 1, `${rude.dials} connections`);
  check("a real running session is adopted", listed.includes(running) && supervisors(running).length === 1);

  console.log("\n4. unchanged: nothing listening and nothing written down");
  check("cleaned up without a comment", filesOf(gone.id).length === 0 && commentsOn(gone.ticket).length === 0);
  await stop(daemon);
} finally {
  for (const pid of frozen) process.kill(pid, "SIGCONT");
  for (const daemon of daemons) await stop(daemon, "SIGKILL");
  for (const pid of supervisors()) process.kill(pid, "SIGKILL");
  for (const server of servers) server.close();
  stub.closeAllConnections();
  stub.close();
  if (failures && process.env.KEEP) console.log(`kept ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
