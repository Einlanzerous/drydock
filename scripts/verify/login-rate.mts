// DRY-130: wrong passwords sent side by side are checked at a bounded rate, and
// the right one still gets in while that goes on. DRY-148: so are wrong current
// passwords sent to the password change route, and empty sign-ins, which are no
// guess, neither fill the log nor count as one.
//
// The guesses that were CHECKED are counted from the daemon's own log, not from
// the answers: a sender who hangs up early gets no answer and has still had a
// guess if the password was looked at.
//
// Flood and owner are told apart by SOURCE ADDRESS (all of 127/8 is loopback on
// Linux). The flood comes from 127.0.0.2; the owner is either at 127.0.0.1, or
// at the flood's own address, which is what everybody behind one proxy looks
// like.
//
// RIG — nothing to start by hand; Linux.
//   (cd daemon && node --import tsx ../scripts/verify/login-rate.mts)
// Daemons on :4440 (PORT) and the next port; a database proxy on PORT+2.
// The accounts half needs a THROWAWAY database, and FAILS without one:
//   docker run -d --rm --name dry130-pg -e POSTGRES_PASSWORD=dry130 \
//     -p 127.0.0.1:4449:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine
//   DRY130_DATABASE_URL=postgres://postgres:dry130@127.0.0.1:4449/postgres
// Each run makes databases of its own there and drops them.
// TIERS=single runs the first half alone. About four minutes for both.
//
// The turn interval is turned down to 200ms. DEFAULTS=1 runs what ships.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>.
// The README lists the measured counts.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? REPO);
const PORT = Number(process.env.PORT ?? 4440);
const DATABASE_URL = process.env.DRY130_DATABASE_URL;
const TIERS = (process.env.TIERS ?? "single,multi").split(",");
const DEFAULTS = process.env.DEFAULTS === "1";

const BURST = 4;
const INTERVAL_MS = DEFAULTS ? 1000 : Number(process.env.DRYDOCK_LOGIN_INTERVAL_MS ?? 200);
const MAX_WAIT_MS = DEFAULTS ? 10 * 1000 : 5 * 1000;
if (!DEFAULTS && INTERVAL_MS > 500) {
  console.error("turn the interval down (500ms at most), or ask for DEFAULTS=1");
  process.exit(2);
}
/** The ticket's 30 seconds. */
const ATTACK_MS = 30 * 1000;
const SENDERS = 100;
const FLOOD_FROM = "127.0.0.2";
const HERE = "127.0.0.1";
/** The most one gate may check in `ms`, plus two for the edges of the window. */
const limit = (ms: number): number => BURST + Math.floor(ms / INTERVAL_MS) + 2;
/** Stated times for the right password during the flood. */
const OTHER_ADDRESS_MS = 2 * INTERVAL_MS + 1000;
const KNOWN_BROWSER_MS = 1000;

const PASSWORD = randomBytes(16).toString("hex");
const OTHER_PASSWORD = randomBytes(16).toString("hex");
const VERIFY = fs.mkdtempSync(path.join(os.tmpdir(), "drydock-dry130."));
fs.mkdirSync(`${VERIFY}/tmp`);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const tally = { passes: 0, failures: 0 };
const check = (n: string, ok: boolean, d = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d ? ` — ${d}` : ""}`);
  if (ok) tally.passes++;
  else tally.failures++;
};

// --- databases ---------------------------------------------------------------

const made: string[] = [];
async function sql(statement: string): Promise<void> {
  const { Client } = createRequire(path.join(REPO, "daemon/package.json"))("pg");
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}
/** An account is seeded once per database, with this run's password. */
async function freshDatabase(): Promise<string> {
  const name = `dry130_${randomBytes(6).toString("hex")}`;
  await sql(`CREATE DATABASE ${name}`);
  made.push(name);
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${name}`;
  return url.href;
}

// --- requests ----------------------------------------------------------------

interface Answer {
  status: number;
  json: any;
  ms: number;
}

/** Status 0 is "no answer": hung up, or refused. */
function request(
  port: number,
  method: string,
  url: string,
  opts: { body?: unknown; from?: string; token?: string; hangUpMs?: number; signal?: AbortSignal } = {},
): Promise<Answer> {
  const started = performance.now();
  return new Promise((resolve) => {
    const done = (status: number, text = ""): void => {
      let json: any = {};
      try {
        json = JSON.parse(text);
      } catch {
        /* no body */
      }
      resolve({ status, json, ms: performance.now() - started });
    };
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      {
        host: HERE,
        port,
        method,
        path: url,
        localAddress: opts.from ?? HERE,
        agent: false,
        signal: opts.signal,
        headers: {
          "Content-Type": "application/json",
          ...(data ? { "Content-Length": Buffer.byteLength(data) } : {}),
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => done(res.statusCode ?? 0, text));
        res.on("error", () => done(0));
      },
    );
    req.on("error", () => done(0));
    if (opts.hangUpMs) setTimeout(() => req.destroy(), opts.hangUpMs);
    req.end(data);
  });
}

const login = (
  port: number,
  name: string,
  password: string,
  opts: { from?: string; device?: string; hangUpMs?: number; signal?: AbortSignal } = {},
): Promise<Answer> => request(port, "POST", "/api/auth/login", { ...opts, body: { name, password, device: opts.device } });

/**
 * SENDERS wrong passwords at a time, for as long as `stop` is not called. Every
 * other one hangs up after 40ms, to try for a guess without paying the wait.
 */
function flood(
  port: number,
  opts: { name?: string; from?: string[]; device?: string; senders?: number } = {},
): { stop: () => Promise<number> } {
  const gone = new AbortController();
  const from = opts.from ?? [FLOOD_FROM];
  let sent = 0;
  const loops = Array.from({ length: opts.senders ?? SENDERS }, async (_, i) => {
    while (!gone.signal.aborted) {
      sent++;
      await login(port, opts.name ?? "owner", `wrong-${i}-${sent}`, {
        from: from[i % from.length],
        device: opts.device,
        hangUpMs: i % 2 ? 40 : undefined,
        signal: gone.signal,
      });
      await sleep(10);
    }
  });
  return {
    stop: async () => {
      gone.abort();
      await Promise.all(loops);
      return sent;
    },
  };
}

// --- daemons -----------------------------------------------------------------

interface Daemon {
  port: number;
  log: () => string;
  /** Wrong passwords the daemon says it checked. */
  checked: () => number;
  stop: () => Promise<void>;
}

const daemons = new Set<ChildProcess>();
let count = 0;

async function start(port: number, extra: Record<string, string>, keep = `${VERIFY}/d${count++}`): Promise<Daemon> {
  fs.mkdirSync(keep, { recursive: true });
  const up = async (): Promise<boolean> => (await request(port, "GET", "/healthz")).status === 200;
  if (await up()) throw new Error(`something already answers on :${port}`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")));
  const LOG = `${keep}/daemon.log`;
  fs.rmSync(LOG, { force: true });
  const child = spawn("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(ROOT, "daemon"),
    env: {
      ...clean,
      TMPDIR: `${VERIFY}/tmp`,
      // Empty rather than absent, or a checkout's `.env` fills them in.
      DRYDOCK_DATABASE_URL: "",
      DRYDOCK_MULTI_USER: "",
      DRYDOCK_AUTH_PASSWORD_HASH: "",
      DRYDOCK_AUTH_SECRET: "",
      DRYDOCK_AUTH_USER: "owner",
      DRYDOCK_AUTH_PASSWORD: PASSWORD,
      DRYDOCK_PORT: String(port),
      DRYDOCK_HOST: HERE,
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: `${keep}/sessions/`,
      DRYDOCK_STATE_FILE: `${keep}/state.json`,
      DRYDOCK_AUTH_KEY_FILE: `${keep}/auth-key`,
      DRYDOCK_ACCESS_TOKENS_FILE: `${keep}/tokens/access.json`,
      DRYDOCK_LOG_FILE: LOG,
      DRYDOCK_LOG_MAX_BYTES: String(1024 * 1024 * 1024),
      DRYDOCK_RUNS_ROOT: `${keep}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${keep}/worktrees`,
      ...(DEFAULTS
        ? { DRYDOCK_LOGIN_BURST: "", DRYDOCK_LOGIN_INTERVAL_MS: "", DRYDOCK_LOGIN_MAX_WAIT_MS: "" }
        : {
            DRYDOCK_LOGIN_BURST: String(BURST),
            DRYDOCK_LOGIN_INTERVAL_MS: String(INTERVAL_MS),
            DRYDOCK_LOGIN_MAX_WAIT_MS: String(MAX_WAIT_MS),
          }),
      ...extra,
    },
    stdio: "ignore",
  });
  daemons.add(child);
  const end = Date.now() + 30 * 1000;
  while (!(await up())) {
    if (child.exitCode !== null || Date.now() > end) throw new Error(`no daemon on :${port} — see ${LOG}`);
    await sleep(100);
  }
  const log = (): string => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8") : "");
  return {
    port,
    log,
    checked: () => log().split('reason="wrong name or password"').length - 1,
    stop: async () => {
      const gone = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await gone;
      daemons.delete(child);
    },
  };
}

/**
 * Guesses checked while `during` runs under `floods`, once the log has settled.
 * `ran` is how long the flood really lasted: `during` can outlast `ms`, and the
 * bound grows with it.
 */
async function counted(d: Daemon, ms: number, floods: () => { stop: () => Promise<number> }[], during?: () => Promise<void>): Promise<{ checked: number; sent: number; ran: number }> {
  // Saved-up turns come back first, so every window starts from the same place.
  await sleep(BURST * INTERVAL_MS + 500);
  const before = d.checked();
  const t0 = performance.now();
  const running = floods();
  const end = sleep(ms);
  await during?.();
  await end;
  const sent = (await Promise.all(running.map((f) => f.stop()))).reduce((a, b) => a + b, 0);
  const ran = performance.now() - t0;
  // An answer can be 1.5s behind its check, and the log line comes after it.
  await sleep(2500);
  return { checked: d.checked() - before, sent, ran };
}

/** Sign in as a person would: try, and on "try again" do so a second later. */
async function getIn(port: number, name: string, password: string, opts: { from?: string; device?: string }): Promise<{ ms: number; refused: number; answer: Answer }> {
  const t0 = performance.now();
  let refused = 0;
  for (;;) {
    const answer = await login(port, name, password, opts);
    if (answer.status === 200 || performance.now() - t0 > MAX_WAIT_MS) {
      return { ms: performance.now() - t0, refused, answer };
    }
    refused++;
    await sleep(1000);
  }
}

// --- the scenarios -----------------------------------------------------------

async function scenarios(d: Daemon, tier: "single" | "multi"): Promise<void> {
  const port = d.port;

  console.log("\n one wrong password, then the right one");
  const wrong = await login(port, "owner", "not-the-password");
  const right = await login(port, "owner", PASSWORD);
  check("the wrong one is a 401", wrong.status === 401, `HTTP ${wrong.status} in ${wrong.ms.toFixed(0)}ms`);
  check("the right one then gets in within 1s", right.status === 200 && right.ms < 1000, `HTTP ${right.status} in ${right.ms.toFixed(0)}ms`);
  const device: string | undefined = right.json.device;
  const session: string = right.json.token;

  console.log("\n what the device token is");
  check("signing in gives one", typeof device === "string");
  const me = await request(port, "GET", "/api/auth/me", { token: session });
  check("a signed-in browser is given one too", typeof me.json.device === "string", `HTTP ${me.status}`);
  const asBearer = await request(port, "GET", "/api/sessions", { token: device });
  const asStream = await request(port, "GET", `/api/events?token=${device}`, { hangUpMs: 500 });
  check("it opens nothing, as a bearer or in a URL", typeof device === "string" && asBearer.status === 401 && asStream.status === 401, `${asBearer.status}, ${asStream.status}`);

  console.log(`\n ${SENDERS} wrong passwords side by side for ${ATTACK_MS / 1000}s`);
  const owner = { far: [] as number[], known: [] as number[], stranger: [] as string[], refused: 0, missed: 0 };
  const attack = await counted(d, ATTACK_MS, () => [flood(port)], async () => {
    const t0 = Date.now();
    await sleep(1500);
    while (Date.now() - t0 < ATTACK_MS - MAX_WAIT_MS) {
      for (const [kind, opts] of [
        ["far", { from: HERE }],
        ["known", { from: FLOOD_FROM, device }],
      ] as const) {
        const got = await getIn(port, "owner", PASSWORD, opts);
        if (got.answer.status === 200) owner[kind].push(got.ms);
        else owner.missed++;
        owner.refused += got.refused;
      }
      const one = await login(port, "owner", PASSWORD, { from: FLOOD_FROM });
      owner.stranger.push(`${one.status}`);
      await sleep(3000);
    }
  });
  console.log(`        sent ${attack.sent}, checked ${attack.checked}`);
  check(`no more than ${limit(ATTACK_MS)} checked`, attack.checked <= limit(ATTACK_MS), `${attack.checked}`);
  check("and the flood was still being served", attack.checked >= ATTACK_MS / INTERVAL_MS / 2, `${attack.checked}`);
  const worst = (times: number[]): string => (times.length ? `${times.length} sign-ins, slowest ${Math.max(...times).toFixed(0)}ms` : "none got in");
  check(`from another address the right password is in within ${OTHER_ADDRESS_MS}ms`, owner.far.length > 0 && owner.missed === 0 && Math.max(...owner.far) <= OTHER_ADDRESS_MS, worst(owner.far));
  check(`from the flood's address, a known browser is in within ${KNOWN_BROWSER_MS}ms`, owner.known.length > 0 && owner.missed === 0 && Math.max(...owner.known) <= KNOWN_BROWSER_MS, worst(owner.known));
  console.log(`        refusals before getting in: ${owner.refused}, gave up: ${owner.missed}`);
  console.log(`        (not promised) a NEW browser at the flood's address was answered: ${owner.stranger.join(" ")}`);

  console.log("\n a flood from eight addresses");
  const many = Array.from({ length: 8 }, (_, i) => `127.0.0.${i + 2}`);
  const manyMs = 9 * INTERVAL_MS + 1000;
  let fromHere: Answer | undefined;
  const eight = await counted(d, 6000, () => [flood(port, { from: many })], async () => {
    await sleep(2000);
    fromHere = await login(port, "owner", PASSWORD);
  });
  check(`no more than ${limit(eight.ran)} checked in ${(eight.ran / 1000).toFixed(1)}s`, eight.checked <= limit(eight.ran), `${eight.checked}`);
  check(`a ninth address is in within ${manyMs}ms`, fromHere?.status === 200 && fromHere.ms <= manyMs, `HTTP ${fromHere?.status} in ${fromHere?.ms.toFixed(0)}ms`);

  console.log("\n a known browser is bounded too");
  const known = await counted(d, 6000, () => [flood(port, { device })]);
  check(`no more than ${limit(known.ran)} checked with its own token`, known.checked <= limit(known.ran), `${known.checked}`);
  const forged = device ? `${device.slice(0, -4)}AAAA` : "forged";
  const both = await counted(d, 6000, () => [flood(port, { senders: 50 }), flood(port, { senders: 50, device: forged })]);
  check("a forged token buys no second queue", both.checked <= limit(both.ran), `${both.checked}`);

  await empties(d, tier);
  if (tier === "multi") await accounts(d, session);
}

/** Nothing to check, so: no place in the queue, no failure counted, few lines. */
async function empties(d: Daemon, tier: "single" | "multi"): Promise<void> {
  console.log("\n a flood of empty sign-ins");
  await sleep(BURST * INTERVAL_MS + 500);
  // A right password puts the failure count back to nothing.
  await login(d.port, "owner", PASSWORD);
  const lines = (): number => d.log().split("login refused").length - 1;
  const before = lines();
  const bodies = [{ name: "owner", password: "" }, { name: "owner" }, ...(tier === "multi" ? [{ name: " ", password: "x" }] : [])];
  const answers: number[] = [];
  const end = Date.now() + 3000;
  await Promise.all(
    Array.from({ length: SENDERS }, async (_, i) => {
      while (Date.now() < end) {
        const body = bodies[i % bodies.length];
        answers.push((await request(d.port, "POST", "/api/auth/login", { body, from: FLOOD_FROM })).status);
      }
    }),
  );
  const odd = answers.filter((s) => s !== 400);
  check("each is a 400", answers.length > SENDERS && odd.length === 0, `${answers.length} sent, ${odd.length} answered otherwise`);
  // Past the longest answer delay, which comes before the line.
  await sleep(2500);
  const written = lines() - before;
  check("they write at most two log lines", written <= 2, `${written}`);
  await login(d.port, "owner", "one-real-mistake");
  await sleep(500);
  const failed = [...d.log().matchAll(/consecutiveFailures=(\d+)/g)].pop()?.[1];
  check("the next wrong password is the first failure", failed === "1", `consecutiveFailures=${failed}`);
}

/** Guesses at the current password, on the route that changes it. */
async function changes(d: Daemon, name: string, id: string, start: string): Promise<void> {
  const url = `/api/users/${id}/password`;
  const change = (token: string, current: string, password: string, from: string, signal?: AbortSignal): Promise<Answer> =>
    request(d.port, "PUT", url, { token, from, signal, body: { current, password } });
  let password = start;
  const signIn = async (): Promise<string> => (await login(d.port, name, password)).json.token;

  /** Every answer is waited for: it is what says a password was looked at. */
  const attack = async (ms: number, token: string, during?: () => Promise<void>): Promise<{ checked: number; ran: number }> => {
    await sleep(BURST * INTERVAL_MS + 500);
    const gone = new AbortController();
    const t0 = performance.now();
    let checked = 0;
    const loops = Array.from({ length: SENDERS }, async (_, i) => {
      while (!gone.signal.aborted) {
        const answer = await change(token, `wrong-${i}`, `${start}-stolen`, FLOOD_FROM, gone.signal);
        if (answer.json.error === "the current password is wrong") checked++;
        await sleep(10);
      }
    });
    const end = sleep(ms);
    await during?.();
    await end;
    gone.abort();
    await Promise.all(loops);
    return { checked, ran: performance.now() - t0 };
  };

  console.log("\n wrong current passwords on the password change route");
  const stolen = await signIn();
  const alone = await attack(6000, stolen);
  check(`no more than ${limit(alone.ran)} checked in ${(alone.ran / 1000).toFixed(1)}s`, alone.checked <= limit(alone.ran), `${alone.checked}`);
  check("and they were still being served", alone.checked >= alone.ran / INTERVAL_MS / 2, `${alone.checked}`);
  const short = await Promise.all(Array.from({ length: 3 }, () => change(stolen, "x", "short", HERE)));
  check("a new password that is too short is a 400, not a guess", short.every((a) => a.status === 400 && /at least/.test(a.json.error)));

  for (const [who, from, fresh] of [
    ["from another address, on the same sign-in", HERE, false],
    ["from the flood's address, signed in again", FLOOD_FROM, true],
  ] as const) {
    const token = await signIn();
    const mine = fresh ? await signIn() : token;
    const next = `${start}-${from}`;
    let got: Answer | undefined;
    // Two sign-ins in the same millisecond get the same token.
    if (fresh && mine === token) throw new Error("rig not usable: the second sign-in got the first one's token");
    await attack(3000, token, async () => {
      await sleep(1500);
      got = await change(mine, password, next, from);
    });
    check(`the right one is taken meanwhile, ${who}`, got?.status === 200 && got.ms <= OTHER_ADDRESS_MS, `HTTP ${got?.status} in ${got?.ms.toFixed(0)}ms`);
    if (got?.status === 200) password = next;
  }
}

/** A token is good for its own account, and only until that password changes. */
async function accounts(d: Daemon, session: string): Promise<void> {
  const port = d.port;
  console.log("\n a second account");
  await request(port, "POST", "/api/users", { token: session, body: { name: "colleague", password: OTHER_PASSWORD } });
  const signed = await login(port, "colleague", OTHER_PASSWORD);
  const theirs: string | undefined = signed.json.device;
  check("they can sign in", signed.status === 200, `HTTP ${signed.status}`);
  const atOwner = await counted(d, 6000, () => [flood(port, { senders: 50 }), flood(port, { senders: 50, device: theirs })]);
  check("their token buys no second queue at the owner's password", atOwner.checked <= limit(atOwner.ran), `${atOwner.checked}`);
  let inMs: Answer | undefined;
  await counted(d, 4000, () => [flood(port)], async () => {
    await sleep(1500);
    inMs = await login(port, "colleague", OTHER_PASSWORD, { from: FLOOD_FROM, device: theirs });
  });
  check("their own browser gets them in past a flood at their address", inMs?.status === 200 && inMs.ms <= KNOWN_BROWSER_MS, `HTTP ${inMs?.status} in ${inMs?.ms.toFixed(0)}ms`);

  const put = await request(port, "PUT", `/api/users/${signed.json.user?.id}/password`, {
    token: signed.json.token,
    body: { current: OTHER_PASSWORD, password: `${OTHER_PASSWORD}-2` },
  });
  const stale = await counted(d, 6000, () => [flood(port, { senders: 50, name: "colleague" }), flood(port, { senders: 50, name: "colleague", device: theirs })]);
  check("after a password change the old token buys nothing", put.status === 200 && stale.checked <= limit(stale.ran), `HTTP ${put.status}, ${stale.checked} checked`);

  await changes(d, "colleague", signed.json.user?.id, `${OTHER_PASSWORD}-2`);
}

/** A database that can be taken away without touching the database. */
async function proxy(port: number, to: URL): Promise<{ cut: () => Promise<void>; restore: () => Promise<void> }> {
  const open = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(to.port || 5432), to.hostname);
    for (const [a, b] of [[client, upstream], [upstream, client]]) {
      open.add(a);
      a.on("error", () => a.destroy());
      a.on("close", () => {
        open.delete(a);
        b.destroy();
      });
      a.pipe(b);
    }
  });
  const restore = (): Promise<void> => new Promise((r) => server.listen(port, HERE, () => r()));
  await restore();
  return {
    restore,
    cut: () =>
      new Promise((r) => {
        server.close(() => r());
        for (const s of open) s.destroy();
      }),
  };
}

async function outage(): Promise<void> {
  console.log("\n a database outage");
  const real = new URL(await freshDatabase());
  const through = new URL(real);
  through.hostname = HERE;
  through.port = String(PORT + 2);
  const db = await proxy(PORT + 2, real);
  const d = await start(PORT + 1, { DRYDOCK_MULTI_USER: "1", DRYDOCK_DATABASE_URL: through.href });
  try {
    check("signs in while the database is there", (await login(d.port, "owner", PASSWORD)).status === 200);
    await db.cut();
    const answers: number[] = [];
    const t0 = performance.now();
    for (let i = 0; i < BURST * 5; i++) answers.push((await login(d.port, "owner", "wrong-during-outage")).status);
    const took = performance.now() - t0;
    check("every sign-in during it is a 503", answers.every((s) => s === 503), [...new Set(answers)].join(" "));
    check("and none of them used up a turn", took < BURST * INTERVAL_MS, `${answers.length} answered in ${took.toFixed(0)}ms`);
    await db.restore();
    // The store's own cooldown after one outage (DRY-58).
    await sleep(11 * 1000);
    const back = await login(d.port, "owner", PASSWORD);
    check("the right password gets straight in afterwards", back.status === 200 && back.ms < 1000, `HTTP ${back.status} in ${back.ms.toFixed(0)}ms`);
    await login(d.port, "owner", "one-real-mistake");
    await sleep(500);
    check("no outage answer was counted as a wrong password", d.checked() === 1 && d.log().includes("consecutiveFailures=1"), `${d.checked()} counted`);
  } finally {
    await d.stop();
    await db.cut();
  }
}

/** Single only: the password is host config, so changing it is a restart. */
async function rotation(): Promise<void> {
  console.log("\n a changed password, one account");
  const keep = `${VERIFY}/rotate`;
  const before = await start(PORT + 1, {}, keep);
  const old: string | undefined = (await login(before.port, "owner", PASSWORD)).json.device;
  await before.stop();
  const after = await start(PORT + 1, { DRYDOCK_AUTH_PASSWORD: OTHER_PASSWORD }, keep);
  const both = await counted(after, 6000, () => [flood(after.port, { senders: 50 }), flood(after.port, { senders: 50, device: old })]);
  check("the old device token buys nothing", typeof old === "string" && both.checked <= limit(both.ran), `${both.checked} checked`);
  await after.stop();
}

async function lanes(): Promise<void> {
  console.log("\n which addresses share a queue");
  const file = path.join(ROOT, "daemon/src/auth/guess-gate.ts");
  if (!fs.existsSync(file)) return check("the gate exists", false);
  const { laneOf } = await import(pathToFileURL(file).href);
  const same = (a: string, b: string): boolean => laneOf(a) === laneOf(b);
  check("one IPv6 /64 is one queue", same("2001:db8:1:2::1", "2001:db8:1:2:ffff:1:2:3"));
  check("another /64 is not", !same("2001:db8:1:2::1", "2001:db8:1:3::1"));
  check("unique-local devices are apart", !same("fd7a:115c:a1e0::1", "fd7a:115c:a1e0::2"));
  check("a mapped IPv4 is that IPv4", same("::ffff:192.0.2.1", "192.0.2.1") && !same("192.0.2.1", "192.0.2.2"));
}

try {
  console.log(`interval ${INTERVAL_MS}ms, burst ${BURST}${DEFAULTS ? " (shipped defaults)" : ""}; daemon from ${ROOT}`);
  for (const tier of TIERS) {
    console.log(`\n=== ${tier === "multi" ? "accounts (Postgres)" : "one password"} ===`);
    if (tier === "multi" && !DATABASE_URL) {
      check("a throwaway database was given (DRY130_DATABASE_URL)", false);
      continue;
    }
    const d = await start(PORT, tier === "multi" ? { DRYDOCK_MULTI_USER: "1", DRYDOCK_DATABASE_URL: await freshDatabase() } : {});
    await scenarios(d, tier as "single" | "multi");
    await d.stop();
    if (tier === "multi") await outage();
    else await rotation();
  }
  await lanes();
} finally {
  for (const child of daemons) child.kill("SIGKILL");
  for (const name of made) await sql(`DROP DATABASE ${name} WITH (FORCE)`).catch(() => {});
  // No sessions were spawned, so there are no supervisors to stop first.
  if (tally.failures === 0) fs.rmSync(VERIFY, { recursive: true, force: true });
  else console.log(`\nlogs kept in ${VERIFY}`);
}
console.log(`\n${tally.passes} passed, ${tally.failures} failed`);
process.exit(tally.failures ? 1 : 0);
