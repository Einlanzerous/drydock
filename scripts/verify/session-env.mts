// DRY-147: a session does not get the daemon's own secrets.
//
// A daemon is given a marker value for every secret it accepts, most of them in
// a `.env` as in production. Each session it starts then looks at its own
// environment and reports the NAMES it has and which of them hold a marker. A
// third session starts a daemon of its own, stripping nothing, which must come up
// on the defaults and not on the outer daemon's database, password and tracker.
//
// RIG: nothing to start by hand, no real CLI, no database (the URL leads nowhere).
//   (cd daemon && node --import tsx ../scripts/verify/session-env.mts)
// Ports 4740 and 4741; PORT overrides the first and the second follows it.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<checkout before this
// change>. The README lists the measured count.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Detail, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? REPO);
const PORT = Number(process.env.PORT ?? 4740);
const INNER = PORT + 1;
const { hashPassword } = (await import(
  pathToFileURL(path.join(REPO, "daemon/src/auth/password.ts")).href
)) as { hashPassword(plain: string): Promise<string> };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let passes = 0;
const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d ? ` — ${d}` : ""}`);
  if (ok) passes++;
  else failures++;
};

// --- rig --------------------------------------------------------------------

const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
// `host` holds the `.env`; env.ts looks upwards from the working directory, so
// the inner daemon runs beside it, not below it.
for (const dir of ["bin", "tmp", "cwd", "host", "inner", "seen"]) fs.mkdirSync(`${VERIFY}/${dir}`);

const mark = (): string => `marker-${crypto.randomBytes(9).toString("hex")}`;
const PASSWORD = mark();
const inFile: Record<string, string> = {
  DRYDOCK_AUTH_PASSWORD_HASH: await hashPassword(PASSWORD),
  DRYDOCK_AUTH_SECRET: mark(),
  DRYDOCK_DATABASE_URL: `postgres://drydock:${mark()}@127.0.0.1:9/drydock`,
  DRYDOCK_DB_PASSWORD: mark(),
  DRYDOCK_SWITCHYARD_TOKEN: mark(),
  DRYDOCK_JIRA_EMAIL: mark(),
  DRYDOCK_JIRA_TOKEN: mark(),
  DRYDOCK_A_SECRET_FROM_NEXT_YEAR: mark(),
  // `pg` reads this one, and a `.env` may hold anything.
  PGPASSWORD: mark(),
  SOME_SERVICE_TOKEN: mark(),
};
const inEnv = { DRYDOCK_AUTH_PASSWORD: PASSWORD };
fs.writeFileSync(
  `${VERIFY}/host/.env`,
  Object.entries({ ...inFile, DRYDOCK_TRACKER: "switchyard", DRYDOCK_SWITCHYARD_URL: "http://127.0.0.1:9" })
    .map(([k, v]) => `${k}=${v}\n`)
    .join(""),
  { mode: 0o600 },
);
fs.writeFileSync(`${VERIFY}/secrets.json`, JSON.stringify(Object.values({ ...inFile, ...inEnv })), { mode: 0o600 });

// Reports names, never values.
fs.writeFileSync(
  `${VERIFY}/look.cjs`,
  `const fs = require("node:fs");
const secrets = JSON.parse(fs.readFileSync("${VERIFY}/secrets.json", "utf8"));
const env = Object.entries(process.env);
const out = "${VERIFY}/seen/" + process.env.DRYDOCK_SESSION_ID;
fs.writeFileSync(out + ".part", JSON.stringify({
  pid: process.ppid,
  names: env.map(([k]) => k),
  leaked: env.filter(([, v]) => secrets.some((s) => v.includes(s))).map(([k]) => k),
}));
fs.renameSync(out + ".part", out);
`,
);
const TSX = pathToFileURL(path.join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;
const INDEX = path.join(ROOT, "daemon/src/index.ts");
/** Where a daemon keeps its files, for the outer and the inner one alike. */
const places = (port: number): Record<string, string> => ({
  DRYDOCK_PORT: String(port),
  DRYDOCK_HOST: "127.0.0.1",
  DRYDOCK_SESSIONS_DIR: `${VERIFY}/sessions-${port}/`,
  DRYDOCK_STATE_FILE: `${VERIFY}/state-${port}.json`,
  DRYDOCK_AUTH_KEY_FILE: `${VERIFY}/auth-key-${port}`,
  DRYDOCK_LOG_FILE: `${VERIFY}/daemon-${port}.log`,
  DRYDOCK_RUNS_ROOT: `${VERIFY}/runs-${port}`,
  DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees-${port}`,
});
const stub = `#!/bin/sh
node ${VERIFY}/look.cjs
if [ -n "$DRY147_INNER" ]; then
  cd ${VERIFY}/inner
  ${Object.entries(places(INNER)).map(([k, v]) => `export ${k}=${v}`).join("\n  ")}
  exec node --import ${TSX} ${INDEX}
fi
exec sleep 600
`;
for (const name of ["claude", "login-shell"]) fs.writeFileSync(`${VERIFY}/bin/${name}`, stub, { mode: 0o755 });

const get = (port: number, url: string, token?: string) =>
  fetch(`http://127.0.0.1:${port}${url}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(5_000),
  });

async function awaitUp(port: number, dead: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await get(port, "/healthz").then(() => true, () => false)) return;
    if (dead()) break;
    await sleep(200);
  }
  throw new Error(`daemon on :${port} never came up`);
}

let daemon: ChildProcess | undefined;
const pids: number[] = [];

async function start(): Promise<void> {
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  for (const port of [PORT, INNER]) {
    if (await get(port, "/healthz").then(() => true, () => false)) {
      throw new Error(`something already answers on :${port}`);
    }
  }
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_") && !(k in inFile)),
  );
  daemon = spawnChild("node", ["--import", TSX, INDEX], {
    cwd: `${VERIFY}/host`,
    env: {
      ...clean,
      ...inEnv,
      ...places(PORT),
      DRYDOCK_SHELL: `${VERIFY}/bin/login-shell`,
      PATH: `${VERIFY}/bin:${process.env.PATH}`,
      TMPDIR: `${VERIFY}/tmp`,
      LC_DRY147: "kept",
    },
    stdio: "ignore",
  });
  await awaitUp(PORT, () => daemon!.exitCode !== null);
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

// --- scenarios --------------------------------------------------------------

interface Seen {
  pid: number;
  names: string[];
  leaked: string[];
}

let token = "";

async function session(command: string, env?: Record<string, string>): Promise<Seen> {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ command, cwd: `${VERIFY}/cwd`, ...(env ? { env } : {}) }),
  });
  if (!res.ok) throw new Error(`spawn failed: ${res.status}`);
  const file = `${VERIFY}/seen/${((await res.json()) as SpawnResponse).session.id}`;
  for (let i = 0; i < 300 && !fs.existsSync(file); i++) await sleep(100);
  const seen = JSON.parse(fs.readFileSync(file, "utf8")) as Seen;
  pids.push(seen.pid);
  return seen;
}

try {
  await start();
  // The rig has to be holding the secrets, or their absence below means nothing.
  const outer = (await (await get(PORT, "/healthz")).json()) as { store?: { kind?: string } };
  const login = await fetch(`http://127.0.0.1:${PORT}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "owner", password: PASSWORD }),
  });
  token = ((await login.json()) as { token?: string }).token ?? "";
  if (outer.store?.kind !== "postgres" || !token) throw new Error("rig not usable: the daemon did not take its settings");

  for (const command of ["claude", "shell"]) {
    console.log(`a ${command} session`);
    const { names, leaked } = await session(command);
    check("holds none of the secrets", leaked.length === 0, leaked.join(", "));
    const own = names.filter((n) => n.startsWith("DRYDOCK_")).sort();
    check(
      "has the daemon's three variables and no other of its settings",
      own.join() === "DRYDOCK_DAEMON_URL,DRYDOCK_SESSION_ID,DRYDOCK_SESSION_KEY",
      own.join(", "),
    );
    const missing = ["PATH", "HOME", "TERM", "TMPDIR", "LC_DRY147"].filter((n) => !names.includes(n));
    check("has what a session needs", missing.length === 0, missing.join(", "));
  }

  console.log("a daemon started inside a session, stripping nothing");
  const { pid } = await session("claude", { DRY147_INNER: "1" });
  await awaitUp(INNER, () => !fs.existsSync(`/proc/${pid}`));
  const health = (await (await get(INNER, "/healthz")).json()) as { store?: { kind?: string } };
  check("keeps its state in a file", health.store?.kind === "file", String(health.store?.kind));
  const auth = (await (await get(INNER, "/api/auth/info")).json()) as { mode?: string };
  check("has no password", auth.mode === "off", String(auth.mode));
  const tracker = (await (await get(INNER, "/api/tracker/info")).json()) as { id?: string };
  check("is on the fixture tracker", tracker.id === "fixture", String(tracker.id));
} catch (err) {
  check("the run finished", false, String(err));
} finally {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const gone = new Promise((r) => daemon!.once("exit", r));
    daemon.kill();
    await gone;
  }
  reap();
  for (const pid of pids) {
    try {
      if (fs.readFileSync(`/proc/${pid}/environ`, "utf8").includes(VERIFY)) process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  if (failures && process.env.KEEP) console.log(`kept ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
