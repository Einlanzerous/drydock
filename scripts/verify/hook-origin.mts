// DRY-131: `/hook/*` is answered for this machine only, and terminal sockets are
// pinged.
//
// The risk is in the first one going too far: a refused hook stops permission
// gates with nothing to see. So each bind address gets a REAL hook, the command
// out of the settings the daemon wrote, run with the environment the daemon gave
// the agent. Refusal is tested from a container and from this machine's own LAN
// address, with the headers sent and the body held back, so an answer at all
// proves the body was not waited for.
//
// RIG — nothing to start by hand; Linux, docker (node:22, alpine) for the
// container checks, which SKIP without it:
//   (cd daemon && node --import tsx ../scripts/verify/hook-origin.mts)
// Daemons on :4440 (PORT). It binds docker0, the LAN address and, with sign-in
// on only, every address. About a minute, most of it watching the default ping.
// With a THROWAWAY database in DRY131_DATABASE_URL it repeats the hook round
// trip on Postgres, `multi` included:
//   docker run -d --rm --name dry131-pg -e POSTGRES_PASSWORD=dry131 \
//     -p 127.0.0.1:4449:5432 --tmpfs /var/lib/postgresql/data postgres:17-alpine
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>.
// The README lists the measured counts.
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? REPO);
const PORT = Number(process.env.PORT ?? 4440);
const DATABASE_URL = process.env.DRY131_DATABASE_URL;
const PASSWORD = randomBytes(16).toString("hex");
const REFUSAL = "hook rejected — not from this machine";
const ROUTES = ["pretooluse", "permissionrequest", "activity", "posttooluse", "stop", "sessionstart", "promptsubmit", "permissiondenied", "posttoolbatch"];
/** The ticket's promise, and how long the default is watched for. */
const PING_WITHIN_MS = 30 * 1000;
const WATCH_MS = 56 * 1000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const tally = { passes: 0, failures: 0, skipped: 0 };
const check = (n: string, ok: boolean, d = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d && !ok ? ` — ${d}` : ""}`);
  if (ok) tally.passes++;
  else tally.failures++;
};
const skip = (n: string, why: string): void => {
  console.log(`  SKIP  ${n} — ${why}`);
  tally.skipped++;
};
async function until<T>(fn: () => T | Promise<T>, ms = 8_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn();
    if (got) return got;
    if (Date.now() > end) return undefined;
    await sleep(50);
  }
}

// --- this machine's addresses ------------------------------------------------

const interfaces = os.networkInterfaces();
const ipv4 = (name: RegExp): string | undefined =>
  Object.entries(interfaces)
    .filter(([n]) => name.test(n))
    .flatMap(([, a]) => a ?? [])
    .find((a) => a.family === "IPv4" && !a.internal)?.address;
const LAN = ipv4(/^(en|eth|wl)/);
const BRIDGE = ipv4(/^docker0$/);
const image = (name: string): boolean => {
  try {
    execFileSync("docker", ["image", "inspect", name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const docker = image("node:22");
const alpine = image("alpine:latest");

// --- rig ---------------------------------------------------------------------

const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
const RAN = `${VERIFY}/ran`;
for (const dir of ["bin", "tmp", "cwd", "ran"]) fs.mkdirSync(`${VERIFY}/${dir}`);

// Runs the PreToolUse command from its own settings file, then stays.
fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const argv = process.argv.slice(2);
const at = ${JSON.stringify(RAN)} + "/" + process.env.DRYDOCK_SESSION_ID;
fs.writeFileSync(at + ".env", JSON.stringify({ url: process.env.DRYDOCK_DAEMON_URL, key: process.env.DRYDOCK_SESSION_KEY }));
if (argv.includes("--stub-gate")) {
  const settings = JSON.parse(fs.readFileSync(argv[argv.indexOf("--settings") + 1], "utf8"));
  const command = settings.hooks.PreToolUse[0].hooks[0].command;
  const hook = spawnSync("sh", ["-c", command], { encoding: "utf8", input: JSON.stringify({
    tool_name: "Bash", tool_input: { command: "echo hi" }, tool_use_id: "toolu_1", permission_mode: "default" }) });
  fs.writeFileSync(at + ".out", hook.stdout);
}
setTimeout(() => {}, 120000);
`,
  { mode: 0o755 },
);

const daemons = new Set<ChildProcess>();

interface Daemon {
  base: string;
  log: () => string;
  token?: string;
  call: (method: string, url: string, body?: unknown) => Promise<{ status: number; json: any }>;
  stop: () => Promise<void>;
}

let count = 0;
/** `dial` is where the harness talks to it, when that is not loopback. */
async function start(host: string, auth: boolean, dial = "127.0.0.1", extra: Record<string, string> = {}): Promise<Daemon> {
  const n = count++;
  // The first is the default ping watch, which outlives several of the others.
  const port = n === 0 ? PORT : PORT + 1 + ((n - 1) % 8);
  const base = `http://${dial}:${port}`;
  const up = (): Promise<boolean> => fetch(`${base}/healthz`).then(() => true, () => false);
  if (await up()) throw new Error(`something already answers on ${base}`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")));
  const LOG = `${VERIFY}/daemon-${n}.log`;
  const child = spawn("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(ROOT, "daemon"),
    env: {
      ...clean,
      PATH: `${VERIFY}/bin:${process.env.PATH}`,
      TMPDIR: `${VERIFY}/tmp`,
      // Empty rather than absent, or a checkout's `.env` fills them in.
      DRYDOCK_DATABASE_URL: "",
      DRYDOCK_MULTI_USER: "",
      DRYDOCK_AUTH_PASSWORD_HASH: "",
      DRYDOCK_AUTH_PASSWORD: auth ? PASSWORD : "",
      DRYDOCK_PORT: String(port),
      DRYDOCK_HOST: host,
      // The probes call it `drydock`, which a daemon with no password would
      // refuse for that alone, before the caller is looked at (DRY-145).
      DRYDOCK_ALLOWED_HOSTS: "drydock",
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: `${VERIFY}/s${n}/`,
      DRYDOCK_STATE_FILE: `${VERIFY}/state-${n}.json`,
      DRYDOCK_AUTH_KEY_FILE: `${VERIFY}/auth-key-${n}`,
      DRYDOCK_ACCESS_TOKENS_FILE: `${VERIFY}/tokens-${n}/access.json`,
      DRYDOCK_LOG_FILE: LOG,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
      ...extra,
    },
    stdio: "ignore",
  });
  daemons.add(child);
  if (!(await until(async () => child.exitCode !== null || (await up()), 20_000)) || child.exitCode !== null) {
    throw new Error(`daemon on ${base} never came up — see ${LOG}`);
  }
  const d: Daemon = {
    base,
    log: () => fs.readFileSync(LOG, "utf8"),
    call: async (method, url, body) => {
      const res = await fetch(base + url, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(d.token ? { Authorization: `Bearer ${d.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    },
    stop: async () => {
      for (const s of (await d.call("GET", "/api/sessions")).json.sessions ?? []) {
        await d.call("POST", `/api/sessions/${s.id}/kill`);
      }
      const gone = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await gone;
      daemons.delete(child);
    },
  };
  if (auth) {
    d.token = (await d.call("POST", "/api/auth/login", { name: "owner", password: PASSWORD })).json.token;
    if (!d.token) throw new Error(`could not sign in to ${base}`);
  }
  return d;
}

async function session(d: Daemon, extra: Record<string, unknown> = {}): Promise<{ id: string; url: string; key: string }> {
  const res = await d.call("POST", "/api/sessions", {
    command: "claude", cwd: `${VERIFY}/cwd`, worktree: false, ...extra,
  });
  const id = res.json.session?.id as string;
  const file = `${RAN}/${id}.env`;
  if (!(await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").endsWith("}")))) {
    throw new Error(`the stand-in agent never started (HTTP ${res.status})`);
  }
  return { id, ...JSON.parse(fs.readFileSync(file, "utf8")) };
}

const gates = async (d: Daemon, id: string): Promise<number> =>
  (await d.call("GET", "/api/sessions")).json.sessions.find((s: any) => s.id === id)?.pendingPermissions ?? 0;

/** The open gate's id, off the event stream as a page gets it. */
async function gateId(d: Daemon, id: string): Promise<string | undefined> {
  const stop = new AbortController();
  const headers: Record<string, string> = d.token ? { Authorization: `Bearer ${d.token}` } : {};
  const feed = await fetch(`${d.base}/api/events`, { headers, signal: stop.signal });
  let text = "";
  try {
    for await (const chunk of feed.body!) {
      text += Buffer.from(chunk).toString("utf8");
      const snapshot = /^data: (\{"type":"gate-snapshot".*)$/m.exec(text);
      if (snapshot) {
        return JSON.parse(snapshot[1]).gates.find((g: any) => g.sessionId === id)?.gate.requestId;
      }
    }
  } finally {
    stop.abort();
  }
  return undefined;
}

/** A real hook raises a gate, and the answer reaches it. */
async function roundTrip(label: string, host: string, auth: boolean, dial?: string, extra: Record<string, string> = {}, autonomous = false) {
  const d = await start(host, auth, dial, extra);
  const s = await session(d, { args: ["--stub-gate"], autonomous, acceptGates: autonomous });
  const raised = await until(async () => (await gates(d, s.id)) === 1);
  check(`${label}: the hook raises a gate`, !!raised, `agent was told ${s.url}`);
  if (raised) {
    await d.call("POST", `/api/sessions/${s.id}/permission`, { requestId: await gateId(d, s.id), decision: "allow" });
  }
  const out = `${RAN}/${s.id}.out`;
  await until(() => fs.existsSync(out), raised ? 8_000 : 100);
  check(`${label}: and hears the answer`, fs.existsSync(out) && fs.readFileSync(out, "utf8").includes('"permissionDecision":"allow"'));
  check(`${label}: nothing refused as foreign`, !d.log().includes(REFUSAL));
  await d.stop();
}

// --- a caller that holds its body back ----------------------------------------

interface Req { route: string; headers: Record<string, string>; body?: string }
interface Res { status: number; from: string }

/** Plain Node, because the container runs it too. No body means: declared, never sent. */
const PROBE = `
const net = require("node:net");
const { host, port, requests } = JSON.parse(process.env.PROBE);
const one = (r) => new Promise((done) => {
  const socket = net.connect(port, host);
  let text = "";
  const end = () => {
    clearTimeout(timer);
    done({ status: Number(/^HTTP\\/1\\.1 (\\d{3})/.exec(text)?.[1] ?? 0), from: from ?? "" });
    socket.destroy();
  };
  let from;
  const timer = setTimeout(end, 3000);
  socket.on("connect", () => {
    from = socket.localAddress;
    const length = r.body === undefined ? 1000000 : Buffer.byteLength(r.body);
    const lines = [(r.route === "healthz" ? "GET /healthz" : "POST /hook/" + r.route) + " HTTP/1.1",
      "Host: drydock", "Connection: close", "Content-Type: application/json",
      "Content-Length: " + (r.route === "healthz" ? 0 : length),
      ...Object.entries(r.headers).map(([k, v]) => k + ": " + v)];
    socket.write(lines.join("\\r\\n") + "\\r\\n\\r\\n" + (r.body ?? ""));
  });
  socket.on("data", (d) => { text += d; if (/^HTTP\\/1\\.1 \\d{3}/.test(text)) end(); });
  socket.on("error", end);
  socket.on("close", end);
});
Promise.all(requests.map(one)).then((r) => console.log(JSON.stringify(r)));
`;

const probe = (where: "container" | "host", host: string, port: number, requests: Req[]): Promise<Res[]> => {
  const env = JSON.stringify({ host, port, requests });
  const [cmd, args] =
    where === "container"
      ? ["docker", ["run", "--rm", "-e", `PROBE=${env}`, "node:22", "node", "-e", PROBE]]
      : ["node", ["-e", PROBE]];
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env: { ...process.env, PROBE: env } }, (err, out) =>
      err ? reject(err) : resolve(JSON.parse(out) as Res[]),
    );
  });
};

async function refused(label: string, where: "container" | "host", bind: string, dial: string, auth: boolean) {
  const d = await start(bind, auth, dial);
  const port = Number(new URL(d.base).port);
  const s = await session(d);
  const named = { "X-Drydock-Session": s.id };
  const keys: [string, Record<string, string>][] = [
    ["right key", { ...named, "X-Drydock-Key": s.key }],
    ["wrong key", { ...named, "X-Drydock-Key": "nope" }],
    ["claiming loopback", { ...named, "X-Drydock-Key": s.key, "X-Forwarded-For": "127.0.0.1", "X-Real-IP": "127.0.0.1" }],
  ];
  const asked = keys.flatMap(([what, headers]) => ROUTES.map((route) => ({ what, route, headers })));
  const body = JSON.stringify({ tool_name: "Bash", tool_input: { command: "from outside" }, tool_use_id: "toolu_x" });
  const got = await probe(where, dial, port, [
    { route: "healthz", headers: {} },
    ...asked.map(({ route, headers }) => ({ route, headers })),
  ]);
  const from = got[0].from;
  check(`${label}: the caller reaches the daemon at all`, got[0].status === 200, `HTTP ${got[0].status}`);
  for (const [what] of keys) {
    const statuses = asked.map((a, i) => (a.what === what ? got[i + 1].status : null)).filter((x) => x !== null);
    check(`${label}: ${what}, body held back: all six routes answer 403`, statuses.every((x) => x === 403),
      statuses.join(","));
  }
  // Whole, with the right key: what would raise a gate if it were heard.
  const [full] = await probe(where, dial, port, [{ route: "pretooluse", headers: keys[0][1], body }]);
  await sleep(300);
  check(`${label}: a whole gate request is refused and raises nothing`, full.status === 403 && (await gates(d, s.id)) === 0,
    `HTTP ${full.status}`);
  const lines = d.log().split("\n").filter((l) => l.includes(REFUSAL));
  check(`${label}: each refusal is logged with its caller`,
    // The second container need not get the first one's address.
    lines.length === asked.length + 1 && lines.every((l) => l.includes(`from=${from} `) || l.includes(`from=${full.from} `)),
    `${lines.length} lines, from ${from} and ${full.from}`);
  // Positive control on the same daemon: the agent's own address still counts.
  const gate = await session(d, { args: ["--stub-gate"] });
  check(`${label}: its own agent still raises a gate`, !!(await until(async () => (await gates(d, gate.id)) === 1)));
  await d.stop();
}

// --- pings ---------------------------------------------------------------------

interface Ws {
  on(event: "ping" | "open" | "error", fn: () => void): void;
  terminate(): void;
}
const WebSocket = createRequire(path.join(REPO, "daemon/package.json"))("ws") as new (
  url: string,
  opts: { headers: Record<string, string> },
) => Ws;

/** When each ping arrived, counted from the socket opening. */
async function pinged(d: Daemon, id: string, token: string | undefined, ms: number): Promise<number[] | undefined> {
  const ws = new WebSocket(`${d.base.replace("http", "ws")}/api/sessions/${id}/attach`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  let opened = 0;
  const at: number[] = [];
  ws.on("open", () => (opened = Date.now()));
  ws.on("error", () => {});
  ws.on("ping", () => at.push(Date.now() - opened));
  await sleep(ms);
  ws.terminate();
  return opened ? at : undefined;
}

async function fastPings(): Promise<void> {
  console.log("\n=== ping, turned down to 200 ms ===");
  const d = await start("127.0.0.1", true, undefined, { DRYDOCK_WS_PING_MS: "200" });
  const s = await session(d, { ticket: "DRY-1" });
  const reader = execFileSync(
    "node",
    ["--import", "tsx", path.join(REPO, "scripts/access-token.mts"), "issue", "watcher"],
    {
      cwd: path.join(REPO, "daemon"),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      // Nothing of the daemon this may be running under.
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_"))),
        DRYDOCK_ACCESS_TOKENS_FILE: `${VERIFY}/tokens-${count - 1}/access.json`,
      },
    },
  ).trim();
  for (const [what, token] of [["the owner's terminal", d.token], ["a read token's terminal", reader]] as const) {
    const at = await pinged(d, s.id, token, 1_500);
    check(`${what} is pinged over and over`, (at?.length ?? 0) >= 4, at ? `${at.length} pings` : "never opened");
  }
  await d.stop();
  const off = await start("127.0.0.1", false, undefined, { DRYDOCK_WS_PING_MS: "0" });
  const quiet = await pinged(off, (await session(off)).id, undefined, 1_000);
  check("0 turns it off", quiet?.length === 0, quiet ? `${quiet.length} pings` : "never opened");
  await off.stop();
}

async function defaultPing(): Promise<void> {
  const d = await start("127.0.0.1", false, undefined, { DRYDOCK_WS_PING_MS: "" });
  const at = await pinged(d, (await session(d)).id, undefined, WATCH_MS);
  console.log(`\n=== ping, as shipped (${at?.map((t) => `${(t / 1000).toFixed(1)}s`).join(", ") || "none"}) ===`);
  check("an idle terminal is pinged within 30 s", (at?.[0] ?? Infinity) <= PING_WITHIN_MS);
  check("and again within 30 s of that", (at?.[1] ?? Infinity) - (at?.[0] ?? 0) <= PING_WITHIN_MS);
  await d.stop();
}

// --- the rule by itself ---------------------------------------------------------

const verdicts = <T extends string | undefined>(is: (a: T) => unknown, all: T[]): Promise<[T, boolean][]> =>
  Promise.all(all.map(async (a): Promise<[T, boolean]> => [a, !!(await is(a))]));

async function rule(): Promise<void> {
  console.log("\n=== the rule, by bind address ===");
  const mod = await import(pathToFileURL(path.join(ROOT, "daemon/src/local-peer.ts")).href).catch(() => undefined);
  if (!mod) {
    check("the daemon has a rule for who is local", false, "no daemon/src/local-peer.ts");
    return;
  }
  const loopback = ["127.0.0.1", "127.0.1.1", "::1", "::ffff:127.0.0.1"];
  const foreign = ["203.0.113.5", "::ffff:203.0.113.5", "2001:db8::1", "172.17.0.2", "0.0.0.0", "", undefined];
  const ownV6 = Object.values(interfaces).flatMap((a) => a ?? [])
    .find((a) => a.family === "IPv6" && !a.internal && !a.address.startsWith("fe80"))?.address;
  const own = [LAN, BRIDGE, ownV6].filter((a): a is string => !!a);
  const hosts = ["0.0.0.0", "::", "", "127.0.0.1", "localhost", os.hostname(), "ip6-localhost", "::1", "::ffff:127.0.0.1"];
  for (const host of [...hosts, ...own, ...(LAN ? [`::ffff:${LAN}`] : [])]) {
    const is = await mod.thisMachine(host);
    const bound = own.find((a) => host === a || host === `::ffff:${a}`);
    const mine = bound ? [bound, ...(bound.includes(":") ? [] : [`::ffff:${bound}`])] : [];
    // Bound to a bridge address, the LAN one is ours too: see the round trip.
    const others = own.filter((a) => a !== bound && !(bound === BRIDGE && a === LAN))
      .flatMap((a) => (a.includes(":") ? [a] : [a, `::ffff:${a}`]));
    const wrong = [
      ...(await verdicts(is, [...loopback, ...mine])).filter(([, ok]) => !ok).map(([a]) => `refuses ${a}`),
      ...(await verdicts(is, [...foreign, ...others])).filter(([, ok]) => ok).map(([a]) => `takes ${a}`),
    ];
    check(`DRYDOCK_HOST=${JSON.stringify(host)}`, wrong.length === 0, wrong.join("; "));
  }
}

// --- a daemon bound to one address, in a network of its own --------------------

/**
 * Runs beside `local-peer.ts` in a container, so that addresses can be added and
 * taken away. Bound to the second address of a subnet, so what a process there
 * arrives from is the first: measured, not the bound one.
 */
const PEER = `
import net from "node:net";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
const cjs = createRequire("/x/")("node:net");
const real = cjs.createServer;
let mode = "quiet";
let measurements = 0;
const strangers = [];
cjs.createServer = (...args) => {
  const server = real(...args);
  measurements++;
  if (mode === "fail") {
    server.listen = () => (process.nextTick(() => server.emit("error", new Error("no"))), server);
  } else if (mode !== "quiet") {
    // Ahead of the daemon's own dial, which is what the race needs.
    server.prependOnceListener("listening", () => {
      const socket = new net.Socket();
      socket.on("error", () => {});
      socket.connect({ host: "10.99.0.2", port: server.address().port, localAddress: mode.split(":")[0] }, () => {
        const says = mode.split(":")[1];
        if (says === "guess") socket.write(Buffer.alloc(16, 7));
        if (says === "flood") socket.write(Buffer.alloc(1 << 20));
      });
      strangers.push(socket);
    });
  }
  return server;
};
syncBuiltinESMExports();
const { thisMachine } = await import("/x/local-peer.ts");
let is;
for await (const line of createInterface({ input: process.stdin })) {
  const [what, ...args] = line.split(" ");
  let answer = "ok";
  if (what === "mode") mode = args[0];
  if (what === "bind") is = await thisMachine("10.99.0.2");
  if (what === "ask") answer = (await Promise.all(args.map((a) => is(a)))).join(",");
  if (what === "count") answer = String(measurements);
  console.log(answer);
}
`;

async function ownNetwork(): Promise<void> {
  console.log("\n=== bound to one address, others calling and the address changing ===");
  const module = path.join(ROOT, "daemon/src/local-peer.ts");
  // Docker makes a directory, owned by root, where a mounted file is missing.
  if (!fs.existsSync(module)) {
    check("strangers and a changing address", false, "no daemon/src/local-peer.ts");
    return;
  }
  const holder = `drydock-hook-origin-${process.pid}`;
  const run = (args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" });
  const ip = (commands: string): string => run(["exec", holder, "sh", "-ec", commands]);
  run(["run", "-d", "--rm", "--name", holder, "--network", "none", "--cap-add", "NET_ADMIN", "alpine:latest", "sleep", "120"]);
  let peer: ChildProcess | undefined;
  try {
    ip("for a in 10.99.0.1 10.99.0.2 10.98.0.5 10.98.0.6 10.98.0.7; do ip addr add $a/24 dev lo; done");
    peer = spawn("docker", ["run", "--rm", "-i", "--network", `container:${holder}`,
      "-v", `${module}:/x/local-peer.ts:ro`,
      "node:22", "node", "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", PEER],
      { stdio: ["pipe", "pipe", "inherit"] });
    // A helper that died answers "gone" below; its pipe must not end the run.
    peer.stdin!.on("error", () => {});
    const answers = createInterface({ input: peer.stdout! })[Symbol.asyncIterator]();
    const say = async (line: string): Promise<string> => {
      peer!.stdin!.write(`${line}\n`);
      return (await answers.next()).value ?? "gone";
    };

    // A stranger each, so that one trusted cannot pass for another.
    const strangers = [["10.98.0.5", "silent"], ["10.98.0.6", "guess"], ["10.98.0.7", "flood"]];
    for (const [from, says] of strangers) {
      await say(`mode ${from}:${says}`);
      await say("bind");
      // Twice: once measuring at the start, once again for the refusal.
      const got = await say(`ask ${from}`);
      check(`a stranger that connects first (${says}) is not trusted`, got === "false", got);
      const own = await say("ask 10.99.0.1 10.99.0.2");
      check(`  and what this machine arrives from still is`, own === "true,true", own);
    }

    await say("mode fail");
    await sleep(1_100);
    const kept = await say("ask 10.99.0.1 10.98.0.5");
    check("a measurement that fails keeps the last one and lets nobody new in", kept === "true,false", kept);

    await say("mode quiet");
    await sleep(1_100);
    const before = Number(await say("count"));
    const burst = await say(`ask ${Array(40).fill("10.98.0.5").join(" ")}`);
    const taken = Number(await say("count")) - before;
    check("forty refused callers at once share one measurement", taken === 1 && !burst.includes("true"), `${taken}`);

    // The slot has just been used, and now the address changes.
    ip("ip addr del 10.99.0.2/24 dev lo; ip addr del 10.99.0.1/24 dev lo; " +
      "ip addr add 10.99.0.3/24 dev lo; ip addr add 10.99.0.2/24 dev lo");
    const fresh = await say("ask 10.99.0.3");
    check("a hook from the new address, straight after the change, is taken", fresh === "true", fresh);

    ip("ip addr del 10.99.0.2/24 dev lo; ip addr del 10.99.0.3/24 dev lo; " +
      "ip addr add 10.99.0.4/24 dev lo; ip addr add 10.99.0.2/24 dev lo");
    await sleep(1_100);
    // Asked first, so that nothing else has prompted a new measurement.
    const old = await say("ask 10.99.0.3");
    check("an address that is no longer ours stops being trusted", old === "false", old);
    const now = await say("ask 10.99.0.4");
    check("  and the one that replaced it is", now === "true", now);
  } finally {
    peer?.stdin?.end();
    run(["rm", "-f", holder]);
  }
}

// --- run ------------------------------------------------------------------------

try {
  // Alongside the rest: it is a wait, and starts first so it takes the first port.
  const shipped = defaultPing();
  await sleep(3_000);

  await rule();
  await fastPings();

  if (docker && alpine) await ownNetwork();
  else skip("strangers and a changing address", "no docker, node:22 or alpine");

  console.log("\n=== a real hook, by bind address ===");
  for (const auth of [false, true]) {
    const on = auth ? "sign-in on" : "sign-in off";
    await roundTrip(`127.0.0.1, ${on}`, "127.0.0.1", auth);
    await roundTrip(`localhost, ${on}`, "localhost", auth);
    await roundTrip(`ip6-localhost (::1), ${on}`, "ip6-localhost", auth, "[::1]");
    if (BRIDGE) await roundTrip(`${BRIDGE} only, ${on}`, BRIDGE, auth, BRIDGE);
    else skip(`bound to one address, ${on}`, "no docker0");
  }
  // Every address, so sign-in stays on: this one the LAN can reach.
  await roundTrip("0.0.0.0, sign-in on", "0.0.0.0", true);
  await roundTrip("0.0.0.0, unattended run", "0.0.0.0", true, undefined, {}, true);
  if (LAN) await roundTrip(`${LAN} only, sign-in on`, LAN, true, LAN);
  else skip("bound to the LAN address", "none");

  console.log("\n=== `::`, where the hook command cannot work (the URL has no brackets) ===");
  const dual = await start("::", true);
  const s = await session(dual);
  for (const from of ["127.0.0.1", "[::1]"]) {
    const res = await fetch(`http://${from}:${new URL(dual.base).port}/hook/stop`, {
      method: "POST",
      headers: { "X-Drydock-Session": s.id, "X-Drydock-Key": s.key },
      body: "{}",
    });
    check(`a call by hand from ${from} is taken`, res.status === 200, `HTTP ${res.status}`);
  }
  await dual.stop();

  console.log("\n=== from somewhere else ===");
  if (docker && BRIDGE) {
    await refused("container, sign-in off", "container", BRIDGE, BRIDGE, false);
    await refused("container, sign-in on", "container", BRIDGE, BRIDGE, true);
  } else skip("a caller in a container", "no docker, node:22 or docker0");
  if (LAN) await refused("own LAN address on 0.0.0.0", "host", "0.0.0.0", LAN, true);
  else skip("a second address on this machine", "no LAN interface");

  if (DATABASE_URL) {
    console.log("\n=== on Postgres ===");
    const { Client } = createRequire(path.join(REPO, "daemon/package.json"))("pg");
    for (const [label, auth, extra] of [
      ["off", false, {}],
      ["single", true, {}],
      ["multi", true, { DRYDOCK_MULTI_USER: "1" }],
    ] as const) {
      // A database each: the first account is seeded once per database.
      const name = `hook_origin_${randomBytes(6).toString("hex")}`;
      const admin = new Client(DATABASE_URL);
      await admin.connect();
      await admin.query(`CREATE DATABASE ${name}`);
      await admin.end();
      const url = new URL(DATABASE_URL);
      url.pathname = `/${name}`;
      await roundTrip(`${label} on Postgres`, "127.0.0.1", auth, undefined, { ...extra, DRYDOCK_DATABASE_URL: url.href });
    }
  } else skip("the Postgres backend and `multi`", "no DRY131_DATABASE_URL");

  await shipped;
} finally {
  for (const child of daemons) child.kill("SIGKILL");
  await sleep(300);
  // Supervisors are detached; match this run's dir AND the node exe. The
  // stand-in agents go with them.
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (!fs.readlinkSync(`/proc/${pid}/exe`).includes("node")) continue;
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if ((argv.includes("supervisor/main") || argv.includes(`${VERIFY}/bin/claude`)) && argv.includes(VERIFY)) {
        process.kill(Number(pid), "SIGKILL");
      }
    } catch {
      /* gone, or not ours to read */
    }
  }
  if (tally.failures === 0) fs.rmSync(VERIFY, { recursive: true, force: true });
  else console.log(`\nleft ${VERIFY} for the logs`);
}

console.log(`\n${tally.passes} passed, ${tally.failures} failed, ${tally.skipped} skipped`);
process.exit(tally.failures ? 1 : 0);
