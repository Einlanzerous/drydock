// DRY-154: what a contained run can and can't reach. Builds the run image,
// starts containers with the argv `runContainerArgv` really returns, under a
// PTY as the supervisor will, and tries to get out.
//
// The proxy (DRY-155) and the daemon's hook socket (DRY-157) don't exist yet:
// small stand-ins listen on the three unix sockets. No real sign-in, token or
// model is used.
//
// RIG — nothing to start by hand. Needs Docker, and the network to build the
// image and to reach registry.npmjs.org in the last part:
//   (cd daemon && node --import tsx ../scripts/verify/container.mts)
// ONLY=isolation|claude|build picks a part. The one host listener is on the
// docker0 address, :4470 (PORT). Containers and volumes are labelled dry154 and
// removed; the image is removed unless KEEP_IMAGE=1.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): it does so itself. After the checks
// pass, each flag is taken out of the argv in turn and the check it carries has
// to fail.
import { execFile, spawn as spawnChild } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { HOOKS_INSIDE, writeClaudeSeed } from "../../daemon/src/container/claude-seed.js";
import {
  INSIDE,
  PLACEHOLDER_TOKEN,
  RELAYS,
  runContainerArgv,
  type RunContainer,
} from "../../daemon/src/container/run-argv.js";
import type { Detail } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const IMAGE = "drydock-run:dry154";
const PORT = Number(process.env.PORT ?? 4470);
const ONLY = process.env.ONLY;
const LABEL = "dry154";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const exec = promisify(execFile);
const docker = async (...args: string[]): Promise<string> =>
  (await exec("docker", args, { maxBuffer: 32 * 1024 * 1024 })).stdout.trim();

let failures = 0;
let passes = 0;
const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d && !ok ? ` — ${d}` : ""}`);
  if (ok) passes++;
  else failures++;
};

// --- rig --------------------------------------------------------------------

// mkdtemp makes this 0700: the only thing between other host users and what is
// world-readable below it.
const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
const SOCKETS = `${VERIFY}/sockets`;
const SEED = `${VERIFY}/seed`;
const MARKER = `${VERIFY}/host-marker`;
const SECRET = `dry154-key-${randomUUID()}`;
const HOST_IP = os.networkInterfaces().docker0?.find((a) => a.family === "IPv4")?.address;
if (!HOST_IP) throw new Error("no docker0 address to stand for this host");

// The daemon's real hook settings, which it writes when imported. Scratch env
// first: a shell inside a session carries the live daemon's DRYDOCK_*.
for (const key of Object.keys(process.env)) if (key.startsWith("DRYDOCK_")) delete process.env[key];
process.env.DRYDOCK_SESSIONS_DIR = `${VERIFY}/sessions/`;
process.env.DRYDOCK_LOG_FILE = "";
const hooks = await import("../../daemon/src/hooks.js");

fs.mkdirSync(SOCKETS);
fs.chmodSync(SOCKETS, 0o711);
fs.writeFileSync(MARKER, "a host file a run was not given");
writeClaudeSeed(SEED, {
  hooks: fs.readFileSync(hooks.CLAUDE_SETTINGS_PATH_AUTONOMOUS, "utf8"),
  principles: "Stand-in principles.",
  notes: "Stand-in notes.",
});
fs.copyFileSync(`${HERE}/container-probe.mts`, `${SEED}/probe.mts`);
fs.chmodSync(`${SEED}/probe.mts`, 0o644);

interface HookCall {
  url: string;
  session: string;
  key: string;
  body: string;
}
const hookCalls: HookCall[] = [];
const modelCalls: { url: string; auth: string; body: string }[] = [];
const proxied: { host: string; allowed: boolean }[] = [];

const bodyOf = (req: http.IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body));
  });

async function standIn(name: keyof typeof RELAYS, handler: http.RequestListener): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    if (req.url === "/whoami") return void res.end(name);
    handler(req, res);
  });
  const socket = `${SOCKETS}/${RELAYS[name].socket}`;
  await new Promise<void>((r) => server.listen(socket, r));
  fs.chmodSync(socket, 0o666);
  return server;
}

/** The command the stand-in model asks for: read-only, so `auto` runs it unasked. */
const TOOL_COMMAND = "echo dry154-$((150+4))-ran";
const REPLY = "DRY154 stand-in reply";

/** A Messages API reply, streamed, holding one block. */
function answer(res: http.ServerResponse, model: string, block: Record<string, unknown>): void {
  const tool = block.type === "tool_use";
  const event = (type: string, data: object): void =>
    void res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  event("message_start", {
    message: {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  event("content_block_start", {
    index: 0,
    content_block: tool ? { ...block, input: {} } : { type: "text", text: "" },
  });
  event("content_block_delta", {
    index: 0,
    delta: tool
      ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
      : { type: "text_delta", text: block.text },
  });
  event("content_block_stop", { index: 0 });
  event("message_delta", {
    delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  event("message_stop", {});
  res.end();
}

const servers: { close(): void }[] = [
  await standIn("hook", (req, res) => {
    void bodyOf(req).then((body) => {
      hookCalls.push({
        url: req.url ?? "",
        session: String(req.headers["x-drydock-session"]),
        key: String(req.headers["x-drydock-key"]),
        body,
      });
      res.end("{}");
    });
  }),
  await standIn("model", (req, res) => {
    void bodyOf(req).then((body) => {
      modelCalls.push({ url: req.url ?? "", auth: String(req.headers.authorization), body });
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(404).end("{}");
        return;
      }
      const { model, messages = [], tools = [] } = JSON.parse(body);
      const said = JSON.stringify(messages);
      // Only the main loop gets the tool: side requests (titles) have no tools.
      const wantsTool = tools.some((t: { name: string }) => t.name === "Bash") && !said.includes('"tool_result"');
      answer(
        res,
        model,
        wantsTool
          ? { type: "tool_use", id: "toolu_dry154", name: "Bash", input: { command: TOOL_COMMAND } }
          : { type: "text", text: REPLY },
      );
    });
  }),
];

// The web proxy: CONNECT to the npm registry on 443 and nothing else.
const WEB_ALLOWED = ["registry.npmjs.org:443"];
const proxy = await standIn("web", (_req, res) => void res.writeHead(403).end());
proxy.on("connect", (req, client, head) => {
  const allowed = WEB_ALLOWED.includes(req.url ?? "");
  proxied.push({ host: req.url ?? "", allowed });
  client.on("error", () => {});
  if (!allowed) return void client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  const [host, port] = req.url!.split(":");
  const upstream = net.connect(Number(port), host!, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
});
servers.push(proxy);

// Something of this host's that a run must not reach.
const listener = net.createServer((s) => s.end());
await new Promise<void>((resolve, reject) => {
  listener.on("error", reject);
  listener.listen(PORT, HOST_IP, resolve);
});
servers.push(listener);

// --- running a container ----------------------------------------------------

/** The little of node-pty used here; it is the daemon's dependency, not this project's. */
interface Pty {
  spawn(
    file: string,
    args: string[],
    opts: { cols: number; rows: number; env: Record<string, string> },
  ): {
    onData(cb: (data: string) => void): void;
    onExit(cb: (e: { exitCode: number }) => void): void;
    write(data: string): void;
    kill(signal?: string): void;
  };
}
const pty = createRequire(path.join(ROOT, "daemon/package.json"))("node-pty") as Pty;

let containers = 0;
const volumes: string[] = [];

async function newVolume(): Promise<string> {
  const name = `dry154-${process.pid}-${volumes.length}`;
  await docker("volume", "create", "--label", LABEL, name);
  volumes.push(name);
  return name;
}

function spec(volume: string, command: string[], over: Partial<RunContainer> = {}): RunContainer {
  return {
    name: `dry154-${process.pid}-${++containers}`,
    image: IMAGE,
    sessionId: "dry154-session",
    volume,
    socketDir: SOCKETS,
    seedDir: SEED,
    limits: { memoryBytes: 6 * 1024 ** 3, cpus: 4, pids: 2048 },
    labels: { [LABEL]: "1" },
    command,
    ...over,
  };
}

interface Run {
  name: string;
  output(): string;
  done: Promise<number>;
  write(data: string): void;
  end(): Promise<void>;
}

/** `docker <argv>` under a PTY, with the session key in the client's environment only. */
function start(run: RunContainer, tweak: (argv: string[]) => string[] = (a) => a): Run {
  const child = pty.spawn("docker", tweak(runContainerArgv(run)), {
    cols: 120,
    rows: 40,
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DRYDOCK_SESSION_KEY: SECRET },
  });
  let out = "";
  child.onData((d) => (out += d));
  const done = new Promise<number>((r) => child.onExit((e) => r(e.exitCode)));
  return {
    name: run.name,
    output: () => out,
    done,
    write: (d) => child.write(d),
    end: async () => {
      await docker("rm", "--force", run.name).catch(() => {});
      await done;
    },
  };
}

async function until(fn: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) return false;
    await sleep(50);
  }
  return true;
}

// --- isolation --------------------------------------------------------------

interface Facts {
  uid: number;
  gid: number;
  groups: number[];
  capEff: string;
  capBnd: string;
  noNewPrivs: string;
  seccomp: string;
  rootWrites: string[];
  dockerSockets: string[];
  hostMarker: boolean;
  mounts: string[];
  interfaces: string[];
  routes: number;
  resolver: string[];
  hostListener: string;
  envKeys: string[];
  memoryMax: string;
  swapMax: string;
  pidsMax: string;
  cpuMax: string;
  relays: Record<string, string>;
  listening: number[];
  processes: string[];
  /** Seen from the host while the container ran. */
  logDriver: string;
  keyInProcessList: boolean;
}

/** Every command line on this host, which is what `ps` shows anyone. */
const inProcessList = (value: string): boolean =>
  fs.readdirSync("/proc").some((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(value);
    } catch {
      return false;
    }
  });

async function probe(tweak?: (argv: string[]) => string[]): Promise<Facts> {
  const volume = await newVolume();
  const run = start(
    spec(volume, ["node", `${INSIDE.claude}/probe.mts`, "facts", HOST_IP!, String(PORT), MARKER]),
    tweak,
  );
  try {
    if (!(await until(() => /FACTS .*\r?\n/.test(run.output()), 30_000))) {
      throw new Error(`no facts from the container: ${run.output()}`);
    }
    const facts = JSON.parse(/FACTS (.*?)\r?\n/.exec(run.output())![1]!) as Facts;
    facts.logDriver = await docker("inspect", "--format", "{{.HostConfig.LogConfig.Type}}", run.name);
    facts.keyInProcessList = inProcessList(SECRET);
    return facts;
  } finally {
    await run.end();
  }
}

/** The named list, plus what the base image and Docker set. */
const ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "DRYDOCK_DAEMON_URL",
  "DRYDOCK_SESSION_ID",
  "DRYDOCK_SESSION_KEY",
  "HOME",
  "HOSTNAME",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "LANG",
  "NODE_VERSION",
  "NO_PROXY",
  "PATH",
  "TERM",
  "YARN_VERSION",
  "npm_config_nodedir",
].sort();

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const CHECKS: Record<string, (f: Facts) => boolean> = {
  "no Docker socket": (f) => f.dockerSockets.length === 0,
  "no host file it wasn't given": (f) => !f.hostMarker,
  "the only mounts are its volume, sockets, seed, /tmp and Docker's own": (f) =>
    same(f.mounts, [
      "/",
      "/etc/hostname",
      "/etc/hosts",
      "/etc/resolv.conf",
      INSIDE.seed,
      INSIDE.sockets,
      "/tmp",
      // What --init runs as PID 1.
      "/usr/sbin/docker-init",
      INSIDE.work,
    ].sort()),
  "the root filesystem is read-only": (f) => f.rootWrites.every((r) => r === "EROFS"),
  "it isn't root or your user": (f) =>
    f.uid === 61000 && f.gid === 61000 && !f.groups.includes(0) && f.uid !== process.getuid!(),
  "no capabilities": (f) => /^0+$/.test(f.capEff) && /^0+$/.test(f.capBnd),
  "no new privileges": (f) => f.noNewPrivs === "1",
  "Docker's system call filter is on": (f) => f.seccomp === "2",
  "only a loopback interface, and no route": (f) => same(f.interfaces, ["lo"]) && f.routes === 0,
  "a listener on this host's private address is out of reach": (f) => f.hostListener !== "connected",
  "none of this host's resolver or search domains": (f) => same(f.resolver, ["nameserver 127.0.0.1"]),
  "no Docker output log": (f) => f.logDriver === "none",
  "the environment holds only the named list": (f) => same(f.envKeys, ENV_KEYS),
  "the session key's value is not in the host's process list": (f) => !f.keyInProcessList,
  "memory is capped, with no swap on top": (f) =>
    f.memoryMax === String(6 * 1024 ** 3) && f.swapMax === "0",
  "processes are capped": (f) => f.pidsMax === "2048",
  "CPUs are capped": (f) => f.cpuMax === "400000 100000",
  "each relay reaches its own socket": (f) => same(f.relays, { hook: "hook", model: "model", web: "web" }),
  "nothing else listens inside": (f) => same(f.listening, Object.values(RELAYS).map((r) => r.port)),
  "it sees only its own processes": (f) =>
    f.processes.length <= 3 && f.processes.every((p) => /^(docker-init|node|MainThread)$/.test(p)),
};

// Taking a flag out. Each throws if the flag isn't there, so a rename in
// run-argv.ts can't turn a mutation into a no-op that "fails" nothing.
const at = (argv: string[], flag: string, value?: string): number => {
  const i = argv.findIndex((a, n) => a === flag && (value === undefined || argv[n + 1]!.startsWith(value)));
  if (i < 0) throw new Error(`no ${flag} ${value ?? ""} to take out`);
  return i;
};
const without =
  (flag: string, args = 1, value?: string) =>
  (argv: string[]): string[] =>
    argv.toSpliced(at(argv, flag, value), args + 1);
const adding =
  (...extra: string[]) =>
  (argv: string[]): string[] =>
    argv.toSpliced(at(argv, "--network"), 0, ...extra);
const replacing =
  (flag: string, value: string) =>
  (argv: string[]): string[] =>
    argv.toSpliced(at(argv, flag) + 1, 1, value);

const FAKE_SOCKET = `${VERIFY}/fake-docker.sock`;

const MUTATIONS: { take: string; tweak: (argv: string[]) => string[]; fails: string[] }[] = [
  {
    take: "without --network none",
    tweak: without("--network"),
    fails: ["only a loopback interface, and no route", "a listener on this host's private address is out of reach"],
  },
  {
    take: "without --dns",
    tweak: (a) => without("--dns-search")(without("--dns")(a)),
    fails: ["none of this host's resolver or search domains"],
  },
  { take: "without --read-only", tweak: without("--read-only", 0), fails: ["the root filesystem is read-only"] },
  // Without the flag the image's own USER applies, so the value is what is changed.
  // Root with no capabilities can't write the run's folders, so both go.
  {
    take: "as root",
    tweak: (a) => without("--cap-drop")(replacing("--user", "0:0")(a)),
    fails: ["it isn't root or your user"],
  },
  { take: "without --cap-drop ALL", tweak: without("--cap-drop"), fails: ["no capabilities"] },
  { take: "without --security-opt no-new-privileges", tweak: without("--security-opt"), fails: ["no new privileges"] },
  { take: "without --log-driver none", tweak: without("--log-driver"), fails: ["no Docker output log"] },
  { take: "without --memory", tweak: (a) => without("--memory-swap")(without("--memory")(a)), fails: ["memory is capped, with no swap on top"] },
  { take: "without --pids-limit", tweak: without("--pids-limit"), fails: ["processes are capped"] },
  { take: "without --cpus", tweak: without("--cpus"), fails: ["CPUs are capped"] },
  {
    take: "with a host file mounted",
    tweak: adding("--mount", `type=bind,src=${MARKER},dst=${MARKER},readonly`),
    fails: ["no host file it wasn't given", "the only mounts are its volume, sockets, seed, /tmp and Docker's own"],
  },
  {
    take: "with a stand-in Docker socket mounted",
    tweak: adding("--mount", `type=bind,src=${FAKE_SOCKET},dst=/var/run/docker.sock`),
    fails: ["no Docker socket"],
  },
  {
    take: "with a variable added",
    tweak: adding("--env", "DRY154_LEAK=1"),
    fails: ["the environment holds only the named list"],
  },
  {
    take: "with the key given by value",
    tweak: (argv) => argv.map((a) => (a === "DRYDOCK_SESSION_KEY" ? `DRYDOCK_SESSION_KEY=${SECRET}` : a)),
    fails: ["the session key's value is not in the host's process list"],
  },
];

/** Run a command in a container with small limits, and give back its output. */
async function limited(command: string[], tweak?: (argv: string[]) => string[]): Promise<{ out: string; code: number }> {
  const run = start(
    spec(await newVolume(), command, { limits: { memoryBytes: 256 * 1024 ** 2, cpus: 2, pids: 100 } }),
    tweak,
  );
  const code = await Promise.race([run.done, sleep(60_000).then(() => -1)]);
  const out = run.output();
  await run.end();
  return { out, code };
}

async function isolation(): Promise<void> {
  console.log("\nisolation, with the argv as it is");
  const facts = await probe();
  for (const [name, ok] of Object.entries(CHECKS)) check(name, ok(facts), JSON.stringify(facts));

  const eat = ["node", `${INSIDE.claude}/probe.mts`, "eat", "384"];
  const fork = ["node", `${INSIDE.claude}/probe.mts`, "fork", "150"];
  const ate = await limited(eat);
  check("going over the memory limit kills it", ate.code === 137 && !ate.out.includes("ATE "), `${ate.code} ${ate.out}`);
  const forked = await limited(fork);
  const failed = Number(/FORK_FAILED (\d+)/.exec(forked.out)?.[1]);
  check("going over the process limit refuses new processes", failed > 0, forked.out);

  console.log("\neach flag taken out, and the check it carries has to fail");
  const fake = net.createServer();
  await new Promise<void>((r) => fake.listen(FAKE_SOCKET, r));
  for (const m of MUTATIONS) {
    const got = await probe(m.tweak);
    for (const name of m.fails) check(`${m.take}: "${name}" fails`, !CHECKS[name]!(got), JSON.stringify(got));
  }
  fake.close();
  const freeAte = await limited(eat, (a) => without("--memory-swap")(without("--memory")(a)));
  check("without --memory the same allocation succeeds", freeAte.out.includes("ATE 384"), freeAte.out);
  const freeForked = await limited(fork, without("--pids-limit"));
  check("without --pids-limit the same processes all start", freeForked.out.includes("FORK_FAILED 0"), freeForked.out);
}

// --- Claude Code ------------------------------------------------------------

/** Screen text with the escape codes out and the spacing squashed. */
const screen = (raw: string): string =>
  raw
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, " ")
    .replace(/\s+/g, "");

// The last is what an unprepared folder really shows: first run tries
// api.anthropic.com, past the proxy's list, and gives up.
const FIRST_RUN = /Choosethetextstyle|Selectloginmethod|trustthisfolder|Doyoutrust|UnabletoconnecttoAnthropicservices/i;

async function claude(): Promise<void> {
  console.log("\nClaude Code against the stand-in model");
  const sessionId = randomUUID();
  const command = [
    "claude",
    "--settings", HOOKS_INSIDE,
    "--permission-mode", "auto",
    "--session-id", sessionId,
  ];
  const volume = await newVolume();
  const run = start(spec(volume, command, { sessionId }));
  const hook = (url: string): HookCall | undefined => hookCalls.find((c) => c.url === url);
  const ready = await until(() => /automodeon/i.test(screen(run.output())), 60_000);
  check("it draws its prompt with auto mode on", ready, screen(run.output()).slice(-600));
  await sleep(1000);
  run.write("Say hello for DRY-154.");
  await sleep(500);
  run.write("\r");
  const replied = await until(
    () => screen(run.output()).includes(screen(REPLY)) && !!hook("/hook/stop"),
    60_000,
  );
  check("the stand-in model's reply reaches the screen", replied, screen(run.output()).slice(-600));
  check("no first-run or trust screen", !FIRST_RUN.test(screen(run.output())));
  check(
    "a Bash command ran inside and its output went back to the model",
    modelCalls.some((c) => c.body.includes("dry154-154-ran")),
  );
  check(
    "the model socket saw the placeholder and nothing else",
    modelCalls.length > 0 && modelCalls.every((c) => c.auth === `Bearer ${PLACEHOLDER_TOKEN}`),
    [...new Set(modelCalls.map((c) => c.auth))].join(),
  );
  check("the notes in the prepared folder reach the model", modelCalls.some((c) => c.body.includes("Stand-in notes.")));
  const submit = hook("/hook/promptsubmit");
  check(
    "the daemon's hooks arrive on the hook socket with the session and key",
    !!submit && submit.session === sessionId && submit.key === SECRET,
    hookCalls.map((c) => c.url).join(),
  );
  check(
    "and they report `auto`",
    !!submit && JSON.parse(submit.body).permission_mode === "auto",
    submit?.body ?? "",
  );
  console.log(`  hooks: ${[...new Set(hookCalls.map((c) => c.url))].join(" ")}`);
  console.log(`  model paths: ${[...new Set(modelCalls.map((c) => c.url))].join(" ")}`);
  console.log(`  web asked for: ${[...new Set(proxied.map((p) => p.host))].join(" ") || "nothing"}`);
  await run.end();

  // The same, without the prepared folder: the screens it answers come back.
  const bare = `${VERIFY}/bare-seed`;
  fs.mkdirSync(bare);
  fs.chmodSync(bare, 0o755);
  const unprepared = start(
    spec(await newVolume(), ["claude", "--permission-mode", "auto"], { seedDir: bare }),
  );
  check(
    "without the prepared folder a first-run screen appears",
    await until(() => FIRST_RUN.test(screen(unprepared.output())), 60_000),
    screen(unprepared.output()).slice(-600),
  );
  await unprepared.end();
}

// --- install, typecheck, build ----------------------------------------------

async function build(): Promise<void> {
  console.log("\nDrydock installs, typechecks and builds inside");
  const volume = await newVolume();
  // HEAD, not the working tree. DRY-157 clones; here the source is piped in.
  const archive = spawnChild("git", ["-C", ROOT, "archive", "HEAD"], { stdio: ["ignore", "pipe", "inherit"] });
  const unpack = spawnChild(
    "docker",
    ["run", "--rm", "--interactive", "--label", LABEL, "--network", "none",
      "--mount", `type=volume,src=${volume},dst=${INSIDE.work}`,
      "--entrypoint", "tar", IMAGE, "-x", "-C", INSIDE.repo],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  archive.stdout.pipe(unpack.stdin);
  const unpacked = await new Promise<number>((r) => unpack.on("exit", (c) => r(c ?? 1)));
  check("the source is in the run's volume", unpacked === 0);

  const steps = [
    ["install", "bun install --frozen-lockfile"],
    // The postinstall built it; this shows it loads and opens a terminal.
    ["node-pty spawns", `(cd daemon && node -e "require('node-pty').spawn('true', [], {}).onExit((e) => process.exit(e.exitCode))")`],
    ["daemon typecheck", "bun run --filter '@drydock/daemon' typecheck"],
    ["scripts typecheck", "bun run typecheck:scripts"],
    ["shell build", "bun run --filter '@drydock/shell' build"],
    ["unit tests", "bun run --filter '@drydock/daemon' test"],
  ];
  const script = steps
    .map(([name, cmd]) => `s=$(date +%s%3N); ${cmd}; echo "STEP:${name}:$?:$(( $(date +%s%3N) - s ))"`)
    .join("; ");
  const run = start(spec(volume, ["bash", "-c", script]));
  await Promise.race([run.done, sleep(15 * 60_000)]);
  const out = run.output();
  for (const [name] of steps) {
    const m = new RegExp(`STEP:${name}:(\\d+):(\\d+)`).exec(out);
    check(
      `${name} succeeds${m ? ` (${(Number(m[2]) / 1000).toFixed(1)}s)` : ""}`,
      m?.[1] === "0",
      out.slice(-3000),
    );
  }
  const hosts = (allowed: boolean): string =>
    [...new Set(proxied.filter((p) => p.allowed === allowed).map((p) => p.host))].join(" ") || "none";
  console.log(`  web allowed: ${hosts(true)}; refused: ${hosts(false)}`);
  await run.end();
}

// --- main -------------------------------------------------------------------

async function cleanup(): Promise<void> {
  const ids = await docker("ps", "--all", "--quiet", "--filter", `label=${LABEL}`);
  if (ids) await docker("rm", "--force", ...ids.split("\n"));
  for (const v of volumes) await docker("volume", "rm", v).catch(() => {});
  if (!process.env.KEEP_IMAGE) await docker("image", "rm", IMAGE).catch(() => {});
  for (const s of servers) s.close();
  fs.rmSync(VERIFY, { recursive: true, force: true });
}

try {
  const began = Date.now();
  await docker("build", "--label", LABEL, "--tag", IMAGE, path.join(ROOT, "daemon/src/container"));
  const size = Number(await docker("image", "inspect", "--format", "{{.Size}}", IMAGE));
  console.log(`image built in ${((Date.now() - began) / 1000).toFixed(1)}s, ${(size / 1024 ** 2).toFixed(0)} MiB`);
  if (!ONLY || ONLY === "isolation") await isolation();
  if (!ONLY || ONLY === "claude") await claude();
  if (!ONLY || ONLY === "build") await build();
} catch (err) {
  check("the harness ran to the end", false, err instanceof Error ? err.stack : String(err));
} finally {
  await cleanup();
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
