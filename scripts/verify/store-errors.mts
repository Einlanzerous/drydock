// DRY-116: which database errors start the store's retry cooldown.
//
// A statement the database rejected (a taken account name, a NUL byte) must cost
// nobody anything. A database that cannot be used (stopped, missing a table, too
// slow, failed to migrate) must still cool down exactly as before.
//
// Starts its own multi-user daemon, spawns only `bash`, and takes about two
// minutes because the cooldown windows are constants with no knob to turn down.
//
// RIG — a THROWAWAY database. This drops its `public` schema and stops it:
//   docker run -d --name dry116-pg -e POSTGRES_PASSWORD=dry116 \
//     -p 127.0.0.1:55426:5432 postgres:17-alpine
//   (cd daemon && DRY116_PG_CONTAINER=dry116-pg \
//     DRY116_DATABASE_URL=postgres://postgres:dry116@127.0.0.1:55426/postgres \
//     node --import tsx ../scripts/verify/store-errors.mts)
//   docker rm -fv dry116-pg
// No `--rm` on the run: the outage is a `docker stop`, and the same container has
// to come back.
//
// Port 4540; PORT overrides. DAEMON_ROOT=<another checkout> runs it against that
// daemon instead, which is how to see it fail (README has the measured count).
import { type ChildProcess, execFileSync, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, HealthResponse, SessionsResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4540);
const API = `http://127.0.0.1:${PORT}`;
const DATABASE_URL = process.env.DRY116_DATABASE_URL ?? "";
const CONTAINER = process.env.DRY116_PG_CONTAINER ?? "";
if (!DATABASE_URL || !CONTAINER) {
  console.error("set DRY116_DATABASE_URL and DRY116_PG_CONTAINER (see the header)");
  process.exit(2);
}
const PASSWORD = "dry116-throwaway-pw";
/** Anything that reached the database and came back, on a loopback container. */
const PROMPT_MS = 2_000;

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
const LOG = `${VERIFY}/daemon.log`;
for (const dir of ["tmp", "cwd"]) fs.mkdirSync(`${VERIFY}/${dir}`);

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const psqlArgs = (sql: string): string[] => [
  "exec", CONTAINER, "psql", "-U", "postgres", "-d", new URL(DATABASE_URL).pathname.slice(1),
  "-v", "ON_ERROR_STOP=1", "-tAc", sql,
];
const sql = (text: string): string => docker(...psqlArgs(text));

async function databaseUp(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      // Over TCP: the socket answers during initdb, before the port does.
      docker("exec", CONTAINER, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
      return;
    } catch {
      await sleep(200);
    }
  }
  throw new Error("the database never came up");
}

let daemon: ChildProcess | null = null;

async function start(): Promise<void> {
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  if (await fetch(`${API}/healthz`).then(() => true, () => false)) {
    throw new Error(`something already answers on :${PORT}`);
  }
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")),
  );
  const child = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(ROOT, "daemon"),
    env: {
      ...clean,
      // The daemon writes CLI settings files into os.tmpdir(), which every
      // daemon on this host shares. A throwaway must not rewrite prod's.
      TMPDIR: `${VERIFY}/tmp`,
      DRYDOCK_PORT: String(PORT),
      DRYDOCK_HOST: "127.0.0.1",
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: `${VERIFY}/sessions/`,
      DRYDOCK_STATE_FILE: `${VERIFY}/state.json`,
      DRYDOCK_LOG_FILE: LOG,
      DRYDOCK_AUTH_KEY_FILE: `${VERIFY}/auth-key`,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
      DRYDOCK_MULTI_USER: "1",
      DRYDOCK_AUTH_USER: "owner",
      DRYDOCK_AUTH_PASSWORD: PASSWORD,
      DRYDOCK_DATABASE_URL: DATABASE_URL,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  daemon = child;
  for (let i = 0; i < 150; i++) {
    if (await fetch(`${API}/healthz`).then(() => true, () => false)) return;
    if (child.exitCode !== null) break;
    await sleep(200);
  }
  throw new Error(`daemon on :${PORT} never came up — see ${LOG}`);
}

async function stop(): Promise<void> {
  const child = daemon;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await gone;
}

/** Supervisors are detached; match this run's sessions dir AND the node exe. */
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

interface Answer {
  status: number;
  ms: number;
  raw: string;
  json: Record<string, unknown>;
}

let token = "";

async function call(method: string, route: string, body?: unknown): Promise<Answer> {
  const t0 = Date.now();
  const res = await fetch(`${API}${route}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  const raw = await res.text();
  return {
    status: res.status,
    ms: Date.now() - t0,
    raw,
    json: (raw ? JSON.parse(raw) : {}) as Record<string, unknown>,
  };
}

const login = (name = "owner") => call("POST", "/api/auth/login", { name, password: PASSWORD });
const createUser = (name: string) => call("POST", "/api/users", { name, password: PASSWORD });
const workspace = () => call("GET", "/api/workspace");
const store = async (): Promise<NonNullable<HealthResponse["store"]>> =>
  ((await call("GET", "/healthz")).json as unknown as HealthResponse).store!;
const shown = (a: Answer): string => `${a.status} in ${a.ms}ms ${a.status < 300 ? "" : a.raw.slice(0, 110)}`;

/** Wait out any cooldown, so one failure cannot decide the next section's checks. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const s = await store();
    if (s.ok) return;
    await sleep((s.retryInMs ?? 1_000) + 200);
  }
  throw new Error("the store never recovered");
}

/** The claim in "Done when": healthz still ok, and the next login works at once. */
async function unharmed(after: string): Promise<void> {
  const s = await store();
  check(`${after}: /healthz still reports the store ok`, s.ok && !s.cooling, JSON.stringify(s).slice(0, 140));
  const l = await login();
  check(`${after}: the next login succeeds at once`, l.status === 200 && l.ms < PROMPT_MS, shown(l));
}

/** The other claim: the store is being rested, and says for how long. */
async function cooling(what: string, min: number, max: number): Promise<number> {
  const s = await store();
  const left = s.retryInMs ?? 0;
  check(what, s.cooling === true && left > min && left <= max, `retryInMs ${s.retryInMs}`);
  return left;
}

// --- run --------------------------------------------------------------------

async function main(): Promise<void> {
  await databaseUp();
  sql("drop schema public cascade; create schema public");
  await start();

  console.log("\n1. baseline");
  const first = await login();
  token = String(first.json.token);
  check("the seeded account signs in", first.status === 200, shown(first));
  check("a second account is created", (await createUser("bob")).status === 201);
  const spawned = await call("POST", "/api/sessions", { command: "bash", cwd: `${VERIFY}/cwd` });
  const session = (spawned.json.session as { id?: string } | undefined)?.id;
  check("a shell is running", Boolean(session), shown(spawned));

  console.log("\n2. a taken account name (23505)");
  const dup = await createUser("bob");
  check("it is refused as taken", dup.status === 400 && dup.raw.includes("already an account"), shown(dup));
  await unharmed("duplicate name");
  const again = await createUser("BOB");
  check(
    "asking again, in another case, is still a 400 and not a 503",
    again.status === 400 && again.raw.includes("already an account"),
    shown(again),
  );
  await settle();
  const race = await Promise.all([1, 2, 3, 4].map(() => createUser("carol")));
  const statuses = race.map((r) => r.status).sort().join(",");
  check("four at once: one is created, three are told it is taken", statuses === "201,400,400,400", statuses);
  await unharmed("a creation race");

  console.log("\n3. bytes Postgres will not store (class 22)");
  await settle();
  // Unauthenticated on purpose: anybody who can reach the login page can send it.
  const saved = token;
  token = "";
  const nul = await login("x\u0000y");
  token = saved;
  check("a NUL in a login name is not a success", nul.status !== 200, shown(nul));
  await unharmed("NUL login name");
  await settle();
  const put = await call("PUT", "/api/workspace", { version: 2, layout: "tile", windows: [{ t: "\u0000" }] });
  check("a NUL inside a saved desk is refused", put.status !== 200, shown(put));
  await unharmed("NUL in a desk");
  const desk = await workspace();
  check("and the desk can still be read", desk.status === 200, shown(desk));

  // Classes 40 and 54 have no natural trigger a harness can hit on demand, so a
  // trigger raises them on the desk's insert.
  for (const [name, code] of [["a deadlock", "40P01"], ["a server limit", "54000"]] as const) {
    await settle();
    sql(`create function dry116_raise() returns trigger language plpgsql as
           $f$ begin raise exception 'dry116 ${code}' using errcode = '${code}'; end $f$;
         create trigger dry116_raise before insert on workspaces
           for each row execute function dry116_raise()`);
    const raised = await call("PUT", "/api/workspace", { version: 2, layout: "tile", windows: [] });
    check(`${name} (${code}) reaches the caller`, raised.raw.includes(`dry116 ${code}`), shown(raised));
    await unharmed(`${name} (${code})`);
    sql("drop trigger dry116_raise on workspaces; drop function dry116_raise()");
  }

  console.log("\n4. a database that answers but cannot be used (42P01)");
  await settle();
  sql("alter table workspaces rename to workspaces_gone");
  const gone = await workspace();
  check("a missing table is a 503", gone.status === 503 && gone.raw.includes("does not exist"), shown(gone));
  await cooling("and starts the cooldown", 0, 10_000);
  const fast = await workspace();
  check("the next call does not dial", fast.raw.includes("retrying shortly"), shown(fast));
  sql("alter table workspaces_gone rename to workspaces");
  await settle();
  check("it heals without a restart", (await workspace()).status === 200);

  console.log("\n5. a statement the server gave up on (57014)");
  const locker = spawnChild("docker", psqlArgs("begin; lock table workspaces; select pg_sleep(13); commit"), {
    stdio: "ignore",
  });
  const unlocked = new Promise((r) => locker.once("exit", r));
  await sleep(1_500);
  const stuck = await workspace();
  check("a query stuck behind a lock is a 503", stuck.status === 503 && /timeout/i.test(stuck.raw), shown(stuck));
  await cooling("and starts the cooldown", 0, 10_000);
  await unlocked;

  console.log("\n6. a migration that fails with a constraint code");
  await settle();
  await stop();
  // Migrating rewrites a null checksum, so a trigger on that update fails the
  // migration with whatever code we like, without touching a file.
  sql(`create function dry116_boom() returns trigger language plpgsql as
         $f$ begin raise exception 'dry116 boom' using errcode = '23505'; end $f$;
       create trigger dry116_boom before update on drydock_schema_migrations
         for each row execute function dry116_boom();
       alter table drydock_schema_migrations disable trigger dry116_boom;
       update drydock_schema_migrations set checksum = null where name = '001_workspace.sql';
       alter table drydock_schema_migrations enable trigger dry116_boom`);
  await start();
  // This daemon has no cached identity, so auth answers 503 before the route
  // does; the reason is in /healthz.
  const broken = await workspace();
  const why = (await store()).error ?? "";
  check("the store is refused", broken.status === 503 && why.includes("dry116 boom"), `${broken.status} ${why}`);
  await cooling("a failed migration cools down, whatever its code", 0, 10_000);
  sql("drop trigger dry116_boom on drydock_schema_migrations; drop function dry116_boom()");
  await settle();
  check("and applies once the cause is gone", (await workspace()).status === 200);

  console.log("\n7. the database stopped");
  token = String((await login()).json.token);
  docker("stop", CONTAINER);
  const down = await workspace();
  check("the first call finds out", down.status === 503 && !down.raw.includes("retrying"), shown(down));
  let left = await cooling("first window: up to 10s", 0, 10_000);
  const resting = await workspace();
  check("inside it nothing dials", resting.raw.includes("retrying shortly") && resting.ms < 300, shown(resting));
  const refused = await login();
  check("a new login says accounts are unreachable", refused.status === 503 && refused.raw.includes("unreachable"), shown(refused));
  const noAccount = await createUser("dave");
  check("creating an account is a 503", noAccount.status === 503, shown(noAccount));
  const live = (await call("GET", "/api/sessions")).json as unknown as SessionsResponse;
  check(
    "the shell from before is still running",
    live.sessions?.some((s) => s.id === session && s.status === "running") === true,
    `${live.sessions?.length} listed`,
  );
  for (const [name, min, max] of [["second", 10_000, 20_000], ["third", 20_000, 30_000]] as const) {
    await sleep(left + 200);
    await workspace();
    left = await cooling(`${name} window: up to ${max / 1000}s`, min, max);
  }

  console.log("\n8. coming back, with a rejected statement as the first answer");
  docker("start", CONTAINER);
  await databaseUp();
  await sleep(left + 200);
  // A login is the one request with no identity lookup ahead of it (and this
  // daemon has already done its bootstrap), so the rejected name is the first
  // thing the database is asked. Anything else would succeed first, and so would
  // /healthz's probe.
  await login("x\u0000y");
  docker("stop", CONTAINER);
  await workspace();
  await cooling("it reset the backoff: the next outage starts at 10s", 0, 10_000);
  docker("start", CONTAINER);
  await databaseUp();
  await settle();
  check("and the store heals without a restart", (await login()).status === 200);

  await call("POST", `/api/sessions/${session}/kill`);
  await sleep(500);
}

try {
  await main();
} catch (err) {
  console.error(err);
  failures++;
} finally {
  await stop();
  reap();
  try {
    docker("start", CONTAINER);
  } catch {
    /* already gone */
  }
  fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
