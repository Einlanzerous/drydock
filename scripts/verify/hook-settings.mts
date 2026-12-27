// DRY-114: each daemon has its own `--settings` files, and an agent keeps its
// hooks across a second daemon, a restart, an upgrade and a rollback.
//
// Two daemons share one private TMPDIR, which is what prod, dev and a throwaway
// used to do with the real one. A `claude` that does nothing stands in, and the
// hook commands are RUN out of the settings file each session was started with.
// The last section repeats the upgrade with a real `claude`: a few short haiku
// turns, skipped by STUB_ONLY=1.
//
// RIG — nothing to start by hand:
//   (cd daemon && BASE_ROOT=/tmp/d114-base node --import tsx ../scripts/verify/hook-settings.mts)
// Ports 4521 and 4522; PORT / OTHER_PORT override. BASE_ROOT is a checkout from
// before this change (see the README); without it the upgrade, rollback and
// real-CLI sections SKIP. REAL_CWD (default: this checkout) must be a directory
// `claude` already trusts.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=$BASE_ROOT.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const BASE_ROOT = process.env.BASE_ROOT;
const PORT = Number(process.env.PORT ?? 4521);
const OTHER_PORT = Number(process.env.OTHER_PORT ?? 4522);
const REAL_CWD = process.env.REAL_CWD ?? path.resolve(HERE, "../..");
const STUB_ONLY = process.env.STUB_ONLY === "1";
const GATE_MS = 60_000;
const NAMES = ["drydock-claude-settings.json", "drydock-claude-settings-autonomous.json"];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let passes = 0;
let skipped = 0;
const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d ? ` — ${d}` : ""}`);
  if (ok) passes++;
  else failures++;
};
const skip = (n: string, why: string): void => {
  console.log(`  SKIP  ${n} — ${why}`);
  skipped++;
};

// --- rig --------------------------------------------------------------------

const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
const TMP = `${VERIFY}/tmp`;
const dirFor = (name: string): string => `${VERIFY}/${name}/`;
for (const dir of ["bin", "tmp", "cwd"]) fs.mkdirSync(`${VERIFY}/${dir}`);
fs.writeFileSync(`${VERIFY}/bin/claude`, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });

interface Daemon {
  child: ChildProcess;
  port: number;
  sessions: string;
}
const daemons = new Set<Daemon>();

async function start(root: string, sessions: string, port = PORT, stubCli = true): Promise<Daemon> {
  const url = `http://127.0.0.1:${port}/healthz`;
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  if (await fetch(url).then(() => true, () => false)) throw new Error(`something already answers on :${port}`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")));
  const child = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(root, "daemon"),
    env: {
      ...clean,
      ...(stubCli ? { PATH: `${VERIFY}/bin:${process.env.PATH}` } : {}),
      TMPDIR: TMP,
      DRYDOCK_PORT: String(port),
      DRYDOCK_HOST: "127.0.0.1",
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: sessions,
      DRYDOCK_STATE_FILE: `${VERIFY}/state-${port}.json`,
      DRYDOCK_LOG_FILE: `${VERIFY}/daemon-${port}.log`,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
      DRYDOCK_PERMISSION_TIMEOUT_MS: String(GATE_MS),
      DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS: String(GATE_MS),
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  const daemon = { child, port, sessions };
  daemons.add(daemon);
  for (let i = 0; i < 150; i++) {
    if (await fetch(url).then(() => true, () => false)) return daemon;
    if (child.exitCode !== null) break;
    await sleep(200);
  }
  throw new Error(`daemon on :${port} never came up — see ${VERIFY}/daemon-${port}.log`);
}

async function stop(daemon: Daemon): Promise<void> {
  const { child } = daemon;
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await gone;
  }
  daemons.delete(daemon);
}

/** Supervisors are detached; match this run's directory AND the node exe. */
function reap(): void {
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

// --- client -----------------------------------------------------------------

const api = (d: Daemon): string => `http://127.0.0.1:${d.port}`;

async function post(url: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await res.json()) as Record<string, unknown>;
}

async function spawn(d: Daemon, body: Record<string, unknown> = {}): Promise<string> {
  const res = await post(`${api(d)}/api/sessions`, { command: "claude", cwd: `${VERIFY}/cwd`, ...body });
  const id = (res as unknown as SpawnResponse).session?.id;
  if (!id) throw new Error(`spawn failed: ${JSON.stringify(res)}`);
  return id;
}

async function info(d: Daemon, id: string): Promise<SessionInfo | undefined> {
  const json = (await (await fetch(`${api(d)}/api/sessions`)).json()) as SessionsResponse;
  return json.sessions.find((s) => s.id === id);
}

const coverage = async (d: Daemon, id: string): Promise<string | undefined> =>
  ((await (await fetch(`${api(d)}/api/sessions/${id}/tools`)).json()) as { coverage?: string }).coverage;

const kill = (d: Daemon, id: string) => post(`${api(d)}/api/sessions/${id}/kill`, {});

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 3_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn().catch(() => undefined);
    if (got) return got;
    if (Date.now() > end) return undefined;
    await sleep(50);
  }
}

// --- settings files ---------------------------------------------------------

interface Meta {
  env: Record<string, string>;
  exec: { args: string[] };
}
const meta = (d: Daemon, id: string): Meta => JSON.parse(fs.readFileSync(`${d.sessions}${id}.json`, "utf8")) as Meta;

/** The path this session's CLI was given. */
function settingsPath(d: Daemon, id: string): string {
  const { args } = meta(d, id).exec;
  return args[args.indexOf("--settings") + 1];
}

/** Content AND identity: a rewrite with the same bytes is still a rewrite. */
function stamp(file: string): string {
  const st = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) return "missing";
  return `${createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12)}:${st.mtimeNs}`;
}

/**
 * Run the session's own Bash gate hook against the daemon and answer it. True if
 * a gate was raised and the answer came back to the hook.
 */
async function gates(d: Daemon, id: string): Promise<boolean> {
  const settings = JSON.parse(fs.readFileSync(settingsPath(d, id), "utf8")) as {
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  const hook = settings.hooks.PreToolUse.find((e) => e.matcher.split("|").includes("Bash"));
  if (!hook) return false;
  const child = spawnChild("/bin/sh", ["-c", hook.hooks[0].command], {
    env: { PATH: process.env.PATH, ...meta(d, id).env, DRYDOCK_DAEMON_URL: api(d), DRYDOCK_SESSION_ID: id },
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stdin.end(
    JSON.stringify({ hook_event_name: "PreToolUse", permission_mode: "default", tool_name: "Bash", tool_input: { command: "true" } }),
  );
  const done = new Promise((r) => child.on("close", r));
  const window = attach(d, id);
  const raised = await window.answer("allow");
  if (!raised) child.kill();
  await done;
  window.close();
  return raised && out.includes('"permissionDecision":"allow"');
}

/** The terminal, as a window attached to the session sees it. */
function attach(d: Daemon, id: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${d.port}/api/sessions/${id}/attach`);
  let requestId = "";
  const ready = new Promise((resolve) => (ws.onopen = resolve));
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { type: string; requestId?: string };
    if (message.type === "permission-request") requestId = message.requestId ?? "";
  };
  return {
    ready,
    input: (data: string) => ws.send(JSON.stringify({ type: "input", data })),
    answer: async (decision: string, ms = 5_000): Promise<boolean> => {
      if (!(await until(async () => requestId !== "", ms))) return false;
      await post(`${api(d)}/api/sessions/${id}/permission`, { requestId, decision });
      return true;
    },
    close: () => ws.close(),
  };
}

// --- tests ------------------------------------------------------------------

/** Stand-ins for the files an older daemon left, which agents may hold. */
const shared = NAMES.map((n) => `${TMP}/${n}`);

async function separation(): Promise<void> {
  for (const file of shared) fs.writeFileSync(file, '{"sentinel":"left by another daemon"}');
  const before = shared.map(stamp);

  console.log("\n1. a second daemon on the same host");
  const sessions = dirFor("a");
  let a = await start(ROOT, sessions);
  const mine = [await spawn(a), await spawn(a, { autonomous: true, acceptGates: true })];
  const paths = mine.map((id) => settingsPath(a, id));
  const stamps = paths.map(stamp);
  const b = await start(ROOT, dirFor("b"), OTHER_PORT);
  const theirs = [await spawn(b), await spawn(b, { autonomous: true, acceptGates: true })];
  check("leaves the first one's files unchanged", paths.map(stamp).join() === stamps.join(), `${stamps} -> ${paths.map(stamp)}`);
  check("and uses its own", theirs.every((id) => !paths.includes(settingsPath(b, id))), settingsPath(b, theirs[0]));
  check("files are inside the daemon's sessions dir", paths.every((p) => p.startsWith(`${sessions}hooks/`)), paths[0]);
  check(
    "the shared files are neither rewritten nor removed",
    shared.map(stamp).join() === before.join(),
    `${before} -> ${shared.map(stamp)}`,
  );
  for (const id of theirs) await kill(b, id);
  await stop(b);

  console.log("\n2. a restart");
  await stop(a);
  a = await start(ROOT, sessions);
  check("the sessions keep their paths", mine.map((id) => settingsPath(a, id)).join() === paths.join());
  check("a supervised one still raises a gate", await gates(a, mine[0]));
  check("an unattended one still raises a gate", await gates(a, mine[1]));
  // Every daemon reads each `*.json` in the sessions dir as a session.
  const log = fs.readFileSync(`${VERIFY}/daemon-${PORT}.log`, "utf8");
  check("and the files are not read as sessions", !/different Drydock build|unreadable session/.test(log));
  for (const id of mine) await kill(a, id);
  await stop(a);
}

/** DRY-48's fault must stay a report, not become a daemon that never answers. */
async function unwritable(): Promise<void> {
  console.log("\n3. a sessions dir that cannot be written");
  const sessions = dirFor("locked");
  fs.mkdirSync(sessions);
  fs.chmodSync(sessions, 0o000);
  try {
    const d = await start(ROOT, sessions);
    const ready = await fetch(`${api(d)}/readyz`);
    check("the daemon boots and reports it", ready.status === 503, ready.status);
    await stop(d);
  } catch (err) {
    check("the daemon boots and reports it", false, (err as Error).message);
  }
  fs.chmodSync(sessions, 0o700);

  // The first boot after the upgrade: a live agent, and no hooks/ yet.
  let d = await start(ROOT, sessions);
  const id = await spawn(d);
  await stop(d);
  fs.rmSync(`${sessions}hooks`, { recursive: true, force: true });
  fs.chmodSync(sessions, 0o500);
  try {
    d = await start(ROOT, sessions);
    check("with a live agent it still adopts it", (await info(d, id))?.status === "running");
    await kill(d, id);
    await stop(d);
  } catch (err) {
    check("with a live agent it still adopts it", false, (err as Error).message);
  }
  fs.chmodSync(sessions, 0o700);
}

async function upgrade(base: string): Promise<void> {
  const sessions = dirFor("up");
  console.log("\n4. an upgrade, with agents from the old daemon running");
  let d = await start(base, sessions);
  const old = [await spawn(d), await spawn(d, { autonomous: true, acceptGates: true })];
  const oldPaths = old.map((id) => settingsPath(d, id));
  const oldStamps = oldPaths.map(stamp);
  check("the baseline uses the shared files", oldPaths.every((p) => shared.includes(p)), oldPaths[0]);
  await stop(d);

  d = await start(ROOT, sessions);
  check("their files are left as they were", oldPaths.map(stamp).join() === oldStamps.join());
  check("the supervised one raises a gate", await gates(d, old[0]));
  check("the unattended one raises a gate", await gates(d, old[1]));
  check(
    "and each keeps its tool-history coverage",
    (await coverage(d, old[0])) === "gated" && (await coverage(d, old[1])) === "reported",
    `${await coverage(d, old[0])}, ${await coverage(d, old[1])}`,
  );
  const fresh = [await spawn(d), await spawn(d, { autonomous: true, acceptGates: true })];
  const freshPaths = fresh.map((id) => settingsPath(d, id));
  check("a new one starts from the daemon's own", freshPaths.every((p) => p.startsWith(`${sessions}hooks/`)), freshPaths[0]);
  check("with coverage read the same way", (await coverage(d, fresh[0])) === "gated" && (await coverage(d, fresh[1])) === "reported");

  console.log("\n5. a rollback, then forward again");
  const freshStamps = freshPaths.map(stamp);
  await stop(d);
  d = await start(base, sessions);
  check("the old daemon leaves the new files alone", freshPaths.map(stamp).join() === freshStamps.join() && !freshStamps.includes("missing"));
  check("an agent from the new daemon raises a gate under it", await gates(d, fresh[1]));
  check("and keeps its coverage", (await coverage(d, fresh[1])) === "reported");
  await stop(d);
  d = await start(ROOT, sessions);
  check("after rolling forward, the old agent raises a gate", await gates(d, old[0]));
  check("and so does the new one", await gates(d, fresh[0]));
  for (const id of [...old, ...fresh]) await kill(d, id);
  await stop(d);
}

/** A real CLI reads the file itself, so only it can say the hooks survived. */
async function realTier(base: string): Promise<void> {
  console.log("\n6. real CLI: started by the old daemon, gated by the new one");
  const sessions = dirFor("real");
  const turn = async (d: Daemon, id: string, name: string): Promise<boolean> => {
    const marker = `${VERIFY}/${name}`;
    const window = attach(d, id);
    await window.ready;
    await sleep(1_500);
    window.input(`Run this bash command and nothing else: touch ${marker}`);
    await sleep(500);
    window.input("\r");
    const raised = await window.answer("allow", 40_000);
    const ran = await until(async () => fs.existsSync(marker), 20_000);
    await sleep(3_000); // let the turn end before anything is typed again
    window.close();
    return raised && ran === true;
  };
  const real = (d: Daemon): Promise<string> =>
    spawn(d, { cwd: REAL_CWD, args: ["--permission-mode", "manual", "--model", "haiku", "--strict-mcp-config"] });

  let d = await start(base, sessions, PORT, false);
  const old = await real(d);
  await sleep(6_000);
  check("under the old daemon it raises a gate", await turn(d, old, "one"));
  await stop(d);

  d = await start(ROOT, sessions, PORT, false);
  check("after the upgrade it still does", await turn(d, old, "two"));
  const fresh = await real(d);
  await sleep(6_000);
  await stop(d);
  d = await start(ROOT, sessions, PORT, false);
  check("a new agent raises one after a restart", await turn(d, fresh, "three"));
  await kill(d, old);
  await kill(d, fresh);
  await stop(d);
}

// --- main -------------------------------------------------------------------

try {
  await separation();
  await unwritable();
  if (BASE_ROOT) {
    await upgrade(BASE_ROOT);
    if (STUB_ONLY) skip("real CLI", "STUB_ONLY=1");
    else await realTier(BASE_ROOT);
  } else {
    skip("upgrade, rollback and real CLI", "BASE_ROOT is not set");
  }
} finally {
  for (const daemon of daemons) daemon.child.kill("SIGKILL");
  reap();
  await sleep(500);
  if (failures) console.log(`\n  left for a look: ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}

console.log(`\n${passes} passed, ${failures} failed, ${skipped} skipped`);
process.exit(failures ? 1 : 0);
