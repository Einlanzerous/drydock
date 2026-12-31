// DRY-145: with sign-in off, the daemon refuses a browser page it doesn't know
// (`Origin`) and a name it doesn't answer to (`Host`).
//
// The requests are made from here, so both headers are whatever a case says.
// What a real browser sends is browser-origin-ui.mts's business. Where a request
// should have done something, this looks for what it would have DONE (a file the
// spawned command writes, bytes typed into a session), not only the status.
//
// RIG — nothing to start by hand:
//   (cd daemon && node --import tsx ../scripts/verify/browser-origin.mts)
// Ports 4440-4448; PORT moves the base. The sign-in `multi` run needs a
// THROWAWAY Postgres in DRY145_DATABASE_URL (or DRY106_DATABASE_URL):
//   docker run -d --rm --name pg145 -e POSTGRES_HOST_AUTH_METHOD=trust \
//     -p 127.0.0.1:4459:5432 --tmpfs /var/lib/postgresql/data postgres:17-alpine
//
// A daemon on loopback alone does not trust the machine's own names, so half the
// cases need one that is bound elsewhere. It is bound to ONE address, a Docker
// bridge where there is one (nothing off this host can reach that), never to
// every interface. BIND_ADDRESS overrides.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<checkout of the release
// before this one>. The README lists the measured count.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  check, daemons, env, freshDatabase, inRun, issue, PASSWORD, REPO, reap, ROOT, skip, sleep, stop,
  tally, until, VERIFY,
} from "./access-rig.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = Number(process.env.PORT ?? 4440);
const DATABASE = process.env.DRY145_DATABASE_URL ?? process.env.DRY106_DATABASE_URL;
const EVIL = "http://evil.example";
const LOG = `${VERIFY}/daemon.log`;

/** One address of this machine that is not loopback, a bridge first. */
function otherAddress(): string {
  if (process.env.BIND_ADDRESS) return process.env.BIND_ADDRESS;
  const all = Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    (list ?? [])
      .filter((a) => a.family === "IPv4" && !a.internal)
      .map((a) => ({ name, address: a.address })),
  );
  const bridge = all.find((a) => a.name === "docker0") ?? all.find((a) => a.name.startsWith("br-"));
  const found = (bridge ?? all[0])?.address;
  if (!found) throw new Error("no non-loopback address; set BIND_ADDRESS");
  return found;
}

// --- rig --------------------------------------------------------------------

interface Daemon {
  child: ChildProcess;
  host: string;
  port: number;
}

const answers = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect(port, host);
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });

/** Every variable this run depends on is set, so a `.env` can fill none of them. */
function daemonEnv(port: number, host: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  return env(port, {
    DRYDOCK_DATABASE_URL: "",
    DRYDOCK_MULTI_USER: "",
    DRYDOCK_AUTH_PASSWORD: "",
    DRYDOCK_AUTH_PASSWORD_HASH: "",
    DRYDOCK_ALLOWED_ORIGINS: "",
    DRYDOCK_ALLOWED_HOSTS: "",
    DRYDOCK_SHELL_URL: "",
    DRYDOCK_HOST: host,
    ...extra,
  });
}

function launch(port: number, host: string, extra: Record<string, string>, output: "ignore" | "pipe") {
  const preload = pathToFileURL(path.join(HERE, "fake-hostname.mts")).href;
  const child = spawnChild("node", ["--import", "tsx", "--import", preload, "src/index.ts"], {
    cwd: path.join(ROOT, "daemon"),
    env: daemonEnv(port, host, extra),
    stdio: ["ignore", output, output],
  });
  daemons.add(child);
  return child;
}

async function boot(offset: number, host: string, extra: Record<string, string> = {}): Promise<Daemon> {
  const port = BASE + offset;
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  if (await answers(host, port)) throw new Error(`something already answers on ${host}:${port}`);
  const child = launch(port, host, extra, "ignore");
  for (let i = 0; i < 150; i++) {
    if (await answers(host, port)) return { child, host, port };
    if (child.exitCode !== null) break;
    await sleep(200);
  }
  throw new Error(`daemon on ${host}:${port} never came up — see ${LOG}`);
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: Record<string, unknown>;
}

/** A request with exactly these headers; `Host` defaults to the address dialled. */
function request(
  d: Daemon,
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: d.host, port: d.port, method, path: url, headers, agent: false }, (res) => {
      let text = "";
      const done = (): void => {
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json });
      };
      // A stream is judged on its status and headers.
      if (res.headers["content-type"]?.includes("event-stream")) {
        res.destroy();
        return done();
      }
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", done);
    });
    req.setTimeout(10_000, () => req.destroy(new Error(`${method} ${url} timed out`)));
    req.on("error", reject);
    req.end(body);
  });
}

/** A request by hand: Node's client will send neither no `Host` nor an empty one. */
function raw(d: Daemon, head: string): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    const socket = net.connect(d.port, d.host, () => socket.write(`${head}\r\n\r\n`));
    socket.on("data", (chunk) => (out += chunk));
    socket.on("close", () => resolve(out));
    socket.on("error", () => resolve(out));
  });
}

interface Ws {
  readyState: number;
  on(event: string, fn: (...args: never[]) => void): void;
  send(data: string): void;
  close(): void;
}
const WebSocketClient = createRequire(path.join(REPO, "daemon/package.json"))("ws") as new (
  url: string,
  opts: { headers: Record<string, string> },
) => Ws;

/** 101 if it opened, having typed `text`; otherwise the status it was refused with. */
function attach(d: Daemon, id: string, headers: Record<string, string>, text?: string): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocketClient(`ws://${d.host}:${d.port}/api/sessions/${id}/attach`, { headers });
    ws.on("open", () => {
      if (text) ws.send(JSON.stringify({ type: "input", data: text }));
      setTimeout(() => (ws.close(), resolve(101)), 150);
    });
    ws.on("error", () => {});
    ws.on("unexpected-response", ((_req: unknown, res: http.IncomingMessage) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }) as (...args: never[]) => void);
    setTimeout(() => resolve(0), 5_000);
  });
}

let markers = 0;
const marker = (): string => `${VERIFY}/cwd-marker/marker-${++markers}`;
const spawnBody = (command: string): string =>
  JSON.stringify({ command: "/bin/sh", args: ["-c", command], cwd: `${VERIFY}/cwd-marker` });

/** POST /api/sessions for a command that writes a file; did the file appear? */
async function spawnWith(
  d: Daemon,
  headers: Record<string, string>,
  contentType = "application/json",
): Promise<{ reply: Reply; ran: boolean }> {
  const file = marker();
  const reply = await request(
    d,
    "POST",
    "/api/sessions",
    { "Content-Type": contentType, ...headers },
    spawnBody(`echo ran > ${file}`),
  );
  const ran = await until(() => fs.existsSync(file), reply.status === 201 ? 8_000 : 1_200);
  return { reply, ran: Boolean(ran) };
}

const acao = (r: Reply): string | undefined => r.headers["access-control-allow-origin"] as string | undefined;
const short = (r: Reply): string => `${r.status} ${r.body.slice(0, 160)}`;

/** Refused in the words the shell's banner prints, with nothing run. */
function refused(r: Reply, code: "origin_refused" | "host_refused"): boolean {
  return r.status === 403 && r.json.code === code;
}

async function sessionCount(d: Daemon): Promise<number> {
  const r = await request(d, "GET", "/api/sessions");
  return (r.json.sessions as unknown[] | undefined)?.length ?? -1;
}

/** Start a session by a trusted path, for the cases that try to reach one. */
async function sessionThatRecords(d: Daemon): Promise<{ id: string; file: string }> {
  const file = marker();
  const r = await request(
    d,
    "POST",
    "/api/sessions",
    { "Content-Type": "application/json" },
    spawnBody(`stty -echo; cat >> ${file}`),
  );
  const id = (r.json.session as { id: string }).id;
  await until(() => fs.existsSync(file));
  return { id, file };
}

async function killAll(d: Daemon): Promise<void> {
  const r = await request(d, "GET", "/api/sessions");
  for (const s of (r.json.sessions ?? []) as { id: string }[]) {
    await request(d, "POST", `/api/sessions/${s.id}/kill`);
  }
}

// --- sign-in off, bound beyond loopback --------------------------------------

async function open(address: string): Promise<void> {
  inRun("off, not loopback-only");
  const d = await boot(0, address, {
    FAKE_HOSTNAME: "DryBox.corp.example",
    DRYDOCK_ALLOWED_ORIGINS: "http://other.lan:8080, https://Proxy.Example/",
    DRYDOCK_ALLOWED_HOSTS: "Listed.Lan.",
    DRYDOCK_SHELL_URL: "http://desk.example:9000/drydock",
  });
  const self = `${d.host}:${d.port}`;

  console.log("another origin");
  for (const [label, contentType] of [["text/plain POST", "text/plain"], ["preflighted POST", "application/json"]]) {
    const { reply, ran } = await spawnWith(d, { Origin: EVIL }, contentType);
    check(`${label}: refused`, refused(reply, "origin_refused"), short(reply));
    check(`${label}: nothing ran`, !ran);
  }
  const preflight = await request(d, "OPTIONS", "/api/sessions", {
    Origin: EVIL,
    "Access-Control-Request-Method": "POST",
    "Access-Control-Request-Headers": "content-type",
  });
  check("the refused preflight still passes, so the reason can be read",
    preflight.status === 204 && acao(preflight) === EVIL && preflight.headers.vary === "Origin",
    `${preflight.status} ${acao(preflight)} ${preflight.headers.vary}`);

  const target = await sessionThatRecords(d);
  const list = await request(d, "GET", "/api/sessions", { Origin: EVIL });
  check("session list: refused", refused(list, "origin_refused") && !list.body.includes(target.id), short(list));
  check("the refusal echoes the origin and names it and the setting",
    acao(list) === EVIL && String(list.json.error).includes(`Only if you recognise ${EVIL}, add it to DRYDOCK_ALLOWED_ORIGINS`),
    `${acao(list)} ${list.body}`);
  const events = await request(d, "GET", "/api/events", { Origin: EVIL });
  check("event stream: refused", refused(events, "origin_refused"), short(events));
  for (const [label, headers] of [
    ["another origin", { Origin: EVIL }],
    ["Origin: null", { Origin: "null" }],
    ["unknown Host, matching Origin", { Host: `evil.example:${d.port}`, Origin: `http://evil.example:${d.port}` }],
    ["unknown Host, no Origin", { Host: `evil.example:${d.port}` }],
    ["another port of the daemon's address", { Origin: `http://${d.host}:8080` }],
  ] as [string, Record<string, string>][]) {
    const status = await attach(d, target.id, headers, `typed-by-${label}\n`);
    check(`WebSocket, ${label}: 403`, status === 403, String(status));
  }
  await sleep(500);
  const typed = fs.readFileSync(target.file, "utf8");
  check("nothing typed reached the session", typed === "", JSON.stringify(typed));

  for (const origin of [
    "null",
    "http://evil.example:5321",
    `http://${d.host}:8080`,
    "http://drybox:8080",
    "https://other.lan:8080",
    "chrome-extension://abcdef",
  ]) {
    const r = await request(d, "GET", "/api/sessions", { Origin: origin });
    check(`Origin ${origin}: refused`, refused(r, "origin_refused"), short(r));
  }

  console.log("an unknown Host");
  for (const [label, headers] of [
    ["with a matching Origin", { Host: `evil.example:${d.port}`, Origin: `http://evil.example:${d.port}` }],
    ["with no Origin", { Host: `evil.example:${d.port}` }],
    ["another machine under ts.net", { Host: "otherbox.tail123.ts.net" }],
    ["a longer name under ts.net", { Host: "drybox.a.b.ts.net" }],
    ["this label under another domain", { Host: "drybox.evil.example" }],
    ["host.docker.internal", { Host: `host.docker.internal:${d.port}` }],
    ["not a host name", { Host: "]bad[" }],
    ["a port out of range", { Host: "localhost:99999999" }],
  ] as [string, Record<string, string>][]) {
    const r = await request(d, "GET", "/api/sessions", headers);
    check(`Host ${label}: refused`, refused(r, "host_refused"), short(r));
  }
  const named = await request(d, "GET", "/api/sessions", { Host: `box.lan:${d.port}` });
  check("the refusal names the host and the setting",
    String(named.json.error).includes("Only if you recognise box.lan, add it to DRYDOCK_ALLOWED_HOSTS"), named.body);
  const spawned = await spawnWith(d, { Host: `evil.example:${d.port}` });
  check("unknown Host: nothing ran", refused(spawned.reply, "host_refused") && !spawned.ran, short(spawned.reply));
  const empty = await raw(d, "GET /api/sessions HTTP/1.1\r\nHost: \r\nConnection: close");
  check("an empty Host: refused", /^HTTP\/1\.1 403[^]*host_refused/.test(empty), empty.slice(0, 60));
  const bare = await raw(d, "GET /api/sessions HTTP/1.0");
  check("no Host at all passes", /^HTTP\/1\.\d 200/.test(bare), bare.slice(0, 60));

  console.log("what passes");
  const passes: [string, Record<string, string>][] = [
    ["no Origin, by address", {}],
    ["no Origin, localhost", { Host: `localhost:${d.port}` }],
    ["no Origin, *.localhost", { Host: "drydock.localhost" }],
    ["no Origin, another address", { Host: "10.9.8.7" }],
    ["no Origin, IPv6", { Host: `[::1]:${d.port}` }],
    ["the daemon's own page", { Origin: `http://${self}` }],
    ["a proxy: https Origin, Host without a port", { Host: "drybox", Origin: "https://drybox" }],
    ["shell on 5321 by address", { Origin: `http://${d.host}:5321` }],
    ["shell on 5320 by address", { Origin: `http://${d.host}:5320` }],
    ["shell on 5321 by localhost", { Host: `localhost:${d.port}`, Origin: "http://localhost:5321" }],
    ["shell on 5320 by localhost, daemon by 127.0.0.1", { Host: `127.0.0.1:${d.port}`, Origin: "http://localhost:5320" }],
    ["shell on 5321 by [::1]", { Host: `localhost:${d.port}`, Origin: "http://[::1]:5321" }],
    ["shell on 5321 by hostname", { Host: `drybox:${d.port}`, Origin: "http://drybox:5321" }],
    ["own name, the whole of it", { Host: `drybox.corp.example:${d.port}` }],
    ["own name, mixed case and a trailing dot", { Host: `DRYBOX.Corp.Example.:${d.port}` }],
    ["own label, trailing dot, Origin without", { Host: `DryBox.:${d.port}`, Origin: "http://drybox:5321" }],
    ["own .local", { Host: `drybox.local:${d.port}`, Origin: "http://drybox.local:5321" }],
    ["own ts.net name", { Host: `drybox.tail123.ts.net:${d.port}`, Origin: "http://drybox.tail123.ts.net:5321" }],
    ["a listed origin", { Origin: "http://other.lan:8080" }],
    ["a listed origin, written otherwise", { Origin: "https://proxy.example" }],
    ["a listed host, its shell", { Host: `listed.lan:${d.port}`, Origin: "http://listed.lan:5321" }],
    ["the shell URL's origin", { Origin: "http://desk.example:9000" }],
    ["the shell URL's host", { Host: `desk.example:${d.port}` }],
  ];
  for (const [label, headers] of passes) {
    const r = await request(d, "GET", "/api/sessions", headers);
    check(`${label}: 200`, r.status === 200, short(r));
  }
  const echoed = await request(d, "GET", "/api/sessions", { Origin: `http://${d.host}:5321` });
  check("a trusted Origin is echoed, with Vary",
    acao(echoed) === `http://${d.host}:5321` && echoed.headers.vary === "Origin", `${acao(echoed)} ${echoed.headers.vary}`);
  const none = await request(d, "GET", "/api/sessions");
  check("no Origin, no Access-Control-Allow-Origin", none.status === 200 && acao(none) === undefined, String(acao(none)));
  const stream = await request(d, "GET", "/api/events", { Origin: `http://${d.host}:5321` });
  check("the event stream echoes it too",
    stream.status === 200 && acao(stream) === `http://${d.host}:5321`, `${stream.status} ${acao(stream)}`);
  const good = await spawnWith(d, { Origin: "http://other.lan:8080" });
  check("a listed origin spawns, and the command runs", good.reply.status === 201 && good.ran, short(good.reply));
  const typing = await attach(d, target.id, { Origin: `http://${d.host}:5321` }, "from-the-shell\n");
  const arrived = await until(() => fs.readFileSync(target.file, "utf8").includes("from-the-shell"));
  check("a trusted WebSocket types into the session", typing === 101 && Boolean(arrived), String(typing));
  const plain = await attach(d, target.id, {}, "from-a-script\n");
  const scripted = await until(() => fs.readFileSync(target.file, "utf8").includes("from-a-script"));
  check("so does one with no Origin", plain === 101 && Boolean(scripted), String(plain));

  console.log("liveness");
  const reduced = (r: Reply): boolean =>
    r.status === 200 && Object.keys(r.json).sort().join() === "ok,status";
  const healthy = await request(d, "GET", "/healthz", {});
  // Whatever the field is called, the sessions dir is in the full report.
  const whole = healthy.body.includes(VERIFY);
  check("/healthz, trusted: the full report", healthy.status === 200 && whole && !reduced(healthy), short(healthy));
  for (const [label, headers] of [
    ["unknown Host", { Host: "evil.example" }],
    ["unknown Origin", { Origin: EVIL }],
    ["malformed Host", { Host: "]bad[" }],
  ] as [string, Record<string, string>][]) {
    const r = await request(d, "GET", "/healthz", headers);
    check(`/healthz, ${label}: ok and status only`, reduced(r) && !r.body.includes(VERIFY), short(r));
    check(`/healthz, ${label}: no Access-Control-Allow-Origin`, acao(r) === undefined, String(acao(r)));
  }
  const ready = await request(d, "GET", "/readyz", { Host: "evil.example", Origin: EVIL });
  check("/readyz answers any Host", ready.status === 200 && ready.json.ready === true, short(ready));

  console.log("hooks");
  await hooks(d, target.id);
  const file = fs.readFileSync(LOG, "utf8");
  check("a refusal is logged with what would allow it",
    file.includes("browser request refused (DRY-145)") && file.includes("DRYDOCK_ALLOWED_ORIGINS, only if you recognise it"));
  const lines = file.split("\n").filter((l) => l.includes("browser request refused") && l.includes("host=otherbox"));
  await request(d, "GET", "/api/sessions", { Host: "otherbox.tail123.ts.net" });
  const again = fs.readFileSync(LOG, "utf8").split("\n")
    .filter((l) => l.includes("browser request refused") && l.includes("host=otherbox"));
  check("repeats are not logged again", lines.length === 1 && again.length === 1, `${lines.length} ${again.length}`);
  check("the boot line says the check is on", file.includes("browser check (DRY-145)") && file.includes("on — sign-in is off"));

  await tokens(d);
  await killAll(d);
  await stop(d.child);
}

/** The environment a spawned CLI got, which is what its hooks run with. */
function sessionEnv(d: Daemon, id: string): Record<string, string> {
  const meta = JSON.parse(fs.readFileSync(`${VERIFY}/sessions-${d.port}/${id}.json`, "utf8")) as {
    env: Record<string, string>;
  };
  return meta.env;
}

/** What only the hook rule answers, so that no other 403 can stand in for it. */
const HOOK_RULE = "hooks are not taken from a browser";

async function hooks(d: Daemon, id: string): Promise<void> {
  const hookEnv = sessionEnv(d, id);
  const headers = {
    "Content-Type": "application/json",
    "X-Drydock-Session": id,
    "X-Drydock-Key": hookEnv.DRYDOCK_SESSION_KEY ?? "",
  };
  const body = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  for (const [label, extra] of [
    ["an Origin it would otherwise trust", { Origin: `http://${d.host}:5321` }],
    // Not one the browser check would refuse first: that one never gets here.
    ["Sec-Fetch-Site", { "Sec-Fetch-Site": "same-origin" }],
  ] as [string, Record<string, string>][]) {
    // A gate is held open, so a status that never comes means it was taken.
    const r = await Promise.race([
      request(d, "POST", "/hook/pretooluse", { ...headers, ...extra }, body).catch(() => undefined),
      sleep(1_000).then(() => undefined),
    ]);
    check(`a hook with ${label}: refused`, r?.status === 403 && r.json.error === HOOK_RULE, r ? short(r) : "still open: a gate was raised");
    await clearGates(d, id);
  }

  // The real thing: the command an agent is configured with, with its own env.
  const settings = JSON.parse(
    fs.readFileSync(`${VERIFY}/sessions-${d.port}/hooks/drydock-claude-settings.json`, "utf8"),
  ) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
  const command = settings.hooks.PreToolUse.map((h) => h.hooks[0].command)
    .find((c) => c.includes("/hook/pretooluse"))!;
  const hook = spawnChild("sh", ["-c", command], {
    env: { PATH: process.env.PATH, ...hookEnv },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let out = "";
  hook.stdout.on("data", (chunk) => (out += chunk));
  hook.stdin.end(body);
  const gate = await until(async () => (await gates(d, id))[0]);
  check("a real hook raises a gate", Boolean(gate));
  if (gate) {
    await request(d, "POST", `/api/sessions/${id}/permission`, { "Content-Type": "application/json" },
      JSON.stringify({ requestId: gate, decision: "allow" }));
  }
  await until(() => out.includes("permissionDecision"));
  check("and gets the answer", out.includes('"permissionDecision":"allow"'), out.slice(0, 160));
  hook.kill();
}

/** Ids of the gates a session is waiting on, off the event stream's snapshot. */
function gates(d: Daemon, id: string): Promise<string[]> {
  return new Promise((resolve) => {
    const req = http.get({ host: d.host, port: d.port, path: "/api/events", agent: false }, (res) => {
      let text = "";
      res.on("data", (chunk) => {
        text += chunk;
        if (!text.includes("\n\n")) return;
        req.destroy();
        const frame = JSON.parse(text.split("\n\n")[0].slice(6)) as {
          gates: { sessionId: string; gate: { requestId: string } }[];
        };
        resolve(frame.gates.filter((g) => g.sessionId === id).map((g) => g.gate.requestId));
      });
    });
    req.on("error", () => resolve([]));
  });
}

async function clearGates(d: Daemon, id: string): Promise<void> {
  for (const requestId of await gates(d, id)) {
    await request(d, "POST", `/api/sessions/${id}/permission`, { "Content-Type": "application/json" },
      JSON.stringify({ requestId, decision: "deny" }));
  }
}

// --- access tokens ------------------------------------------------------------

async function tokens(d: Daemon): Promise<void> {
  inRun("off, access tokens");
  console.log("access tokens, under a Host and Origin nobody knows");
  const issued = {
    read: await issue(d.port, "watcher"),
    answer: await issue(d.port, "answerer", "--audience", "answer"),
    start: await issue(d.port, "starter", "--audience", "start"),
  };
  const stranger = { Host: "host.docker.internal:4318", Origin: EVIL };
  const calls: [keyof typeof issued, string, string][] = [
    ["read", "GET", "/api/sessions"],
    ["read", "GET", "/api/events"],
    ["read", "GET", "/api/repos/resolve"],
    ["answer", "GET", "/api/sessions"],
    ["start", "GET", "/api/ticket-runs/preview"],
    ["read", "GET", "/healthz"],
    ["start", "GET", "/readyz"],
    ["read", "GET", "/api/auth/info"],
  ];
  for (const [kind, method, url] of calls) {
    const bearer = { Authorization: `Bearer ${issued[kind]}` };
    const known = await request(d, method, url, bearer);
    const other = await request(d, method, url, { ...bearer, ...stranger });
    // /healthz carries an uptime, so the fields are compared, not the bytes.
    const same = known.status === other.status && acao(known) === acao(other) &&
      Object.keys(known.json).join() === Object.keys(other.json).join();
    check(`${kind} token, ${method} ${url}: as under a known Host`, same,
      `${known.status} ${acao(known)} / ${other.status} ${acao(other)} ${other.body.slice(0, 80)}`);
    // On a route a token is needed for, the header is what it always was.
    if (!["/healthz", "/readyz", "/api/auth/info"].includes(url)) {
      const want = url === "/api/events" ? undefined : "*";
      check(`${kind} token, ${method} ${url}: CORS as before`, acao(other) === want, String(acao(other)));
    }
  }
  const socket = await attach(d, "nothing", { Authorization: `Bearer ${issued.read}`, ...stranger });
  check("read token, a WebSocket: answered as a reader's (404, not 403)", socket === 404, String(socket));
  const bad = await request(d, "GET", "/healthz", { Authorization: "Bearer ddr_nothing", Host: "evil.example" });
  check("a token that isn't good opens nothing", !bad.body.includes(VERIFY), short(bad));
}

// --- sign-in off, bound to loopback ------------------------------------------

async function loopback(): Promise<void> {
  inRun("off, loopback-only");
  console.log("a daemon on loopback alone");
  for (const [offset, host] of [[1, "127.0.0.1"], [2, "localhost"]] as const) {
    const d = await boot(offset, host, {
      FAKE_HOSTNAME: "drybox",
      DRYDOCK_ALLOWED_HOSTS: "listed.lan",
    });
    for (const name of ["drybox", "drybox.local", "drybox.tail123.ts.net", "host.docker.internal"]) {
      const r = await request(d, "GET", "/api/sessions", { Host: `${name}:${d.port}` });
      check(`bound ${host}, Host ${name}: refused`, refused(r, "host_refused"), short(r));
    }
    const ws = await attach(d, "nothing", { Host: `drybox:${d.port}` });
    check(`bound ${host}, WebSocket under its own name: 403`, ws === 403, String(ws));
    for (const name of [`127.0.0.1:${d.port}`, `localhost:${d.port}`, "192.168.7.7", "listed.lan"]) {
      const r = await request(d, "GET", "/api/sessions", { Host: name });
      check(`bound ${host}, Host ${name}: 200`, r.status === 200, short(r));
    }
    await stop(d.child);
  }
}

async function ownNames(address: string): Promise<void> {
  inRun("off, own names");
  console.log("os.hostname() short, .local and fully qualified");
  for (const [offset, hostname] of [[3, "drybox"], [4, "DryBox.local"], [5, "drybox.corp.example."]] as const) {
    const d = await boot(offset, address, { FAKE_HOSTNAME: hostname });
    for (const name of ["drybox", "DRYBOX.local.", "drybox.tail123.ts.net", hostname]) {
      const r = await request(d, "GET", "/api/sessions", { Host: `${name}:${d.port}` });
      check(`${hostname}: Host ${name} is accepted`, r.status === 200, short(r));
    }
    const r = await request(d, "GET", "/api/sessions", { Host: "otherbox.local" });
    check(`${hostname}: another name is refused`, refused(r, "host_refused"), short(r));
    await stop(d.child);
  }
}

// --- settings that don't parse ------------------------------------------------

async function malformed(): Promise<void> {
  inRun("boot");
  console.log("a malformed setting stops the boot");
  for (const [name, value] of [
    ["DRYDOCK_ALLOWED_ORIGINS", "*"],
    ["DRYDOCK_ALLOWED_ORIGINS", "box.lan:8080"],
    ["DRYDOCK_ALLOWED_ORIGINS", "http://box.lan:8080/path"],
    ["DRYDOCK_ALLOWED_ORIGINS", "http://ok.lan,http://box.lan:99999999"],
    ["DRYDOCK_ALLOWED_HOSTS", "*"],
    ["DRYDOCK_ALLOWED_HOSTS", "box.lan:8080"],
    ["DRYDOCK_ALLOWED_HOSTS", "http://box.lan"],
    ["DRYDOCK_ALLOWED_HOSTS", "ok.lan,bad name"],
  ]) {
    const child = launch(BASE + 6, "127.0.0.1", { [name]: value }, "pipe");
    let out = "";
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => (out += d));
    await until(() => child.exitCode !== null, 6_000);
    check(`${name}=${value}: exits with a message naming it`,
      child.exitCode === 1 && out.includes("refusing to start") && out.includes(name),
      `exit ${child.exitCode}`);
    await stop(child);
  }
}

// --- sign-in on ----------------------------------------------------------------

async function signedIn(mode: "single" | "multi"): Promise<void> {
  inRun(mode);
  console.log(`sign-in ${mode}`);
  const d = await boot(mode === "single" ? 7 : 8, "127.0.0.1", {
    DRYDOCK_AUTH_PASSWORD: PASSWORD,
    ...(mode === "multi" ? { DRYDOCK_MULTI_USER: "1", DRYDOCK_DATABASE_URL: await freshDatabase() } : {}),
  });
  const stranger = { Host: "evil.example", Origin: EVIL };
  const json = { "Content-Type": "application/json" };
  const info = await request(d, "GET", "/api/auth/info", stranger);
  check("an unknown page asks what kind of door this is, as before",
    info.status === 200 && info.json.mode === mode && acao(info) === "*", `${short(info)} ${acao(info)}`);
  const preflight = await request(d, "OPTIONS", "/api/sessions", stranger);
  check("preflight: 204 and *", preflight.status === 204 && acao(preflight) === "*", `${preflight.status} ${acao(preflight)}`);
  const login = await request(d, "POST", "/api/auth/login", { ...json, ...stranger },
    JSON.stringify({ name: "owner", password: PASSWORD }));
  check("signs in, as before", login.status === 200 && acao(login) === "*", short(login).slice(0, 60));
  const bearer = { Authorization: `Bearer ${String(login.json.token)}` };
  const anonymous = await request(d, "GET", "/api/sessions", stranger);
  check("no token: 401 and *", anonymous.status === 401 && acao(anonymous) === "*", `${anonymous.status} ${acao(anonymous)}`);
  const list = await request(d, "GET", "/api/sessions", { ...bearer, ...stranger });
  check("with one: 200, * and no Vary", list.status === 200 && acao(list) === "*" && !list.headers.vary,
    `${list.status} ${acao(list)} ${list.headers.vary}`);
  const events = await request(d, "GET", "/api/events", { ...bearer, ...stranger });
  check("event stream: 200 and *", events.status === 200 && acao(events) === "*", `${events.status} ${acao(events)}`);
  const health = await request(d, "GET", "/healthz", stranger);
  check("/healthz: the full report", health.body.includes(VERIFY) && acao(health) === "*", short(health));
  const spawned = await request(d, "POST", "/api/sessions", { ...json, ...bearer, ...stranger },
    spawnBody("stty -echo; sleep 600"));
  const id = (spawned.json.session as { id: string } | undefined)?.id ?? "";
  check("spawns for its token under any Host", spawned.status === 201, short(spawned).slice(0, 80));
  const socket = await attach(d, id, { ...bearer, ...stranger });
  check("and attaches", socket === 101, String(socket));

  const key = sessionEnv(d, id).DRYDOCK_SESSION_KEY ?? "";
  const hook = { ...json, "X-Drydock-Session": id, "X-Drydock-Key": key };
  for (const [label, extra] of [
    ["an Origin", { Origin: `http://127.0.0.1:${d.port}` }],
    ["Sec-Fetch-Site", { "Sec-Fetch-Site": "cross-site" }],
  ] as [string, Record<string, string>][]) {
    const r = await request(d, "POST", "/hook/stop", { ...hook, ...extra }, "{}");
    check(`a hook with ${label}: refused`, r.status === 403 && r.json.error === HOOK_RULE, short(r));
  }
  const real = await request(d, "POST", "/hook/stop", hook, "{}");
  check("a hook without either is taken", real.status === 200, short(real));
  await request(d, "POST", `/api/sessions/${id}/kill`, bearer);
  await stop(d.child);
}

try {
  const address = otherAddress();
  console.log(`bound beyond loopback: ${address}`);
  await open(address);
  await loopback();
  await ownNames(address);
  await malformed();
  await signedIn("single");
  if (DATABASE) {
    await signedIn("multi");
  } else {
    skip("sign-in multi", "no DRY145_DATABASE_URL or DRY106_DATABASE_URL");
  }
} catch (err) {
  check("the run finished", false, String((err as Error).stack ?? err));
} finally {
  for (const child of [...daemons]) await stop(child);
  reap();
  fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${tally.passes} passed, ${tally.failures} failed, ${tally.skipped} skipped`);
process.exit(tally.failures ? 1 : 0);
