// DRY-107: a session on a ticket tells Switchyard when it is working, waiting and
// done, and a tracker that is down, slow or unwilling never gets in its way.
//
// Everything is asserted on the REPORTS THAT ARRIVED at a stand-in Switchyard in
// this process, which holds them to the shipped contract: the strict body, which
// fields go together, and a 409 for a session it has already seen end. The
// "claude" is a shell script and the hooks are posted as the CLI would.
//
// RIG — nothing to start by hand, and no real tracker is ever contacted:
//   (cd daemon && node --import tsx ../scripts/verify/presence.mts)
// Daemon on :4540 (PORT), stub on the port after it. About a minute.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>.
// The README lists the measured counts. DAEMON_ENV='{"DRYDOCK_DATABASE_URL":"…"}'
// adds to the daemon's environment, for the other state tier.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4540);
const STUB = PORT + 1;
const TICKET = "DRY-1";
/** Turned down from a minute, so a beat is something a check can wait for (trap 1). */
const BEAT_MS = 700;
const GATE_MS = 2_500;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let passes = 0;
const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d && !ok ? ` — ${d}` : ""}`);
  if (ok) passes++;
  else failures++;
};

// --- the stand-in tracker ---------------------------------------------------

interface Report {
  at: number;
  ticket: string;
  auth: string;
  status: number;
  source?: string;
  host?: string;
  session_ref: string;
  state: string;
  waiting_on?: string;
  resume?: boolean;
  ending_commented?: boolean;
}
type Mode = "ok" | "hang" | 400 | 401 | 403 | 404 | 503;

const reports: Report[] = [];
const comments: { at: number; ticket: string }[] = [];
const ended = new Set<string>();
let mode: Mode = "ok";
let commentMode: "ok" | "slow" | "fail" = "ok";
let problems: string[] = [];

/** The contract's own rules, so a body the real server would refuse is caught here. */
function problem(b: Record<string, unknown>): string | undefined {
  const known = ["source", "host", "session_ref", "state", "waiting_on", "resume", "ending_commented"];
  const extra = Object.keys(b).filter((k) => !known.includes(k));
  if (extra.length) return `unknown key ${extra}`;
  if (b.source !== "drydock" || !b.host || !b.session_ref) return "source, host or session_ref";
  if (!["working", "waiting", "done"].includes(String(b.state))) return `state ${b.state}`;
  if ((b.state === "waiting") !== ["permission", "turn"].includes(String(b.waiting_on))) return "waiting_on";
  if (b.state === "done" && b.resume) return "resume with done";
  if (b.state !== "done" && b.ending_commented) return "ending_commented without done";
  return undefined;
}

const stub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const answer = (status: number, body: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const error = (status: number, code: string): void =>
      answer(status, { error: { code: "x", message: "stub", details: { code } } });
    const [, ticket, what] = /^\/(?:v1\/tickets|rest\/api\/2\/issue)\/([^/]+)\/?(\w*)$/.exec(req.url ?? "") ?? [];
    if (req.method === "POST" && what === "comments") {
      const finish = (): void => {
        if (commentMode === "fail") return error(500, "stub");
        comments.push({ at: Date.now(), ticket });
        answer(201, {});
      };
      return void setTimeout(finish, commentMode === "slow" ? 1_200 : 0);
    }
    if (what === "presence") {
      const body = JSON.parse(raw) as Report;
      const bad = problem(body as unknown as Record<string, unknown>);
      if (bad) problems.push(bad);
      const row = `${ticket}:${body.session_ref}`;
      let status: number = mode === "ok" ? 200 : mode === "hang" ? 0 : mode;
      if (mode === "ok" && ended.has(row) && body.state !== "done" && !body.resume) status = 409;
      reports.push({ ...body, at: Date.now(), ticket, auth: req.headers.authorization ?? "", status });
      if (status === 0) return; // accepted, never answered
      if (status !== 200) return error(status, status === 409 ? "session_ended" : "stub");
      if (body.state === "done") ended.add(row);
      else ended.delete(row);
      return answer(200, {});
    }
    answer(200, { items: [] });
  });
});

// --- rig --------------------------------------------------------------------

const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
const SESSIONS = `${VERIFY}/sessions/`;
const LOG = `${VERIFY}/daemon.log`;
const api = `http://127.0.0.1:${PORT}`;
for (const dir of ["bin", "tmp", "cwd"]) fs.mkdirSync(`${VERIFY}/${dir}`);
// Leaves when told to, so an exit nobody asked for can be had on demand.
fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/bin/sh\nwhile :; do f="${VERIFY}/exit-$DRYDOCK_SESSION_ID"; [ -e "$f" ] && exit "0$(cat "$f")"; sleep 0.1; done\n`,
  { mode: 0o755 },
);

const daemons = new Set<ChildProcess>();

async function start(extra: Record<string, string> = {}): Promise<ChildProcess> {
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  if (await fetch(`${api}/healthz`).then(() => true, () => false)) {
    throw new Error(`something already answers on :${PORT}`);
  }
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
      DRYDOCK_PRESENCE_HEARTBEAT_MS: String(BEAT_MS),
      DRYDOCK_SESSIONS_DIR: SESSIONS,
      DRYDOCK_STATE_FILE: `${VERIFY}/state.json`,
      DRYDOCK_LOG_FILE: LOG,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
      DRYDOCK_PERMISSION_TIMEOUT_MS: String(GATE_MS),
      ...(JSON.parse(process.env.DAEMON_ENV ?? "{}") as Record<string, string>),
      ...extra,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  daemons.add(child);
  for (let i = 0; i < 150; i++) {
    if (await fetch(`${api}/healthz`).then(() => true, () => false)) return child;
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`daemon on :${PORT} never came up — see ${LOG}`);
}

async function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill(signal);
    await gone;
  }
  daemons.delete(child);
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

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return res.json().catch(() => ({}));
}

async function spawn(body: Record<string, unknown> = {}): Promise<string> {
  const res = await post(`${api}/api/sessions`, {
    command: "claude",
    cwd: `${VERIFY}/cwd`,
    worktree: false,
    ticket: TICKET,
    ...body,
  });
  const id = (res as SpawnResponse).session?.id;
  if (!id) throw new Error(`spawn failed: ${JSON.stringify(res)}`);
  return id;
}

async function info(id: string): Promise<SessionInfo | undefined> {
  const json = (await (await fetch(`${api}/api/sessions`)).json()) as SessionsResponse;
  return json.sessions.find((s) => s.id === id);
}

const kill = (id: string) => post(`${api}/api/sessions/${id}/kill`, {});
const leave = (id: string): void => fs.writeFileSync(`${VERIFY}/exit-${id}`, "");

/** Post a hook as the session's own CLI would, with the key it was given. */
function hook(id: string, name: string, body: object = {}): Promise<unknown> {
  const { env } = JSON.parse(fs.readFileSync(`${SESSIONS}${id}.json`, "utf8")) as { env: Record<string, string> };
  return post(`${api}/hook/${name}`, body, {
    "X-Drydock-Session": id,
    "X-Drydock-Key": env.DRYDOCK_SESSION_KEY ?? "",
  }).catch(() => ({}));
}
const gate = (id: string, command: string) =>
  hook(id, "pretooluse", { tool_name: "Bash", tool_input: { command }, tool_use_id: `t-${command}` });

async function answer(id: string): Promise<void> {
  const ws = await attach(id);
  await until(() => ws.requestId() !== "");
  await post(`${api}/api/sessions/${id}/permission`, { requestId: ws.requestId(), decision: "allow" });
  ws.close();
}

async function attach(id: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/sessions/${id}/attach`);
  let requestId = "";
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { type: string; requestId?: string };
    if (message.type === "permission-request") requestId = message.requestId ?? "";
  };
  await new Promise((resolve) => (ws.onopen = resolve));
  return {
    requestId: () => requestId,
    input: (data: string) => ws.send(JSON.stringify({ type: "input", data })),
    close: () => ws.close(),
  };
}

async function until(fn: () => boolean | Promise<boolean>, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await sleep(25);
  }
}

// --- reading what arrived ---------------------------------------------------

const of = (id: string): Report[] => reports.filter((r) => r.session_ref === id);
const say = (r: Report | undefined): string => (r ? [r.state, r.waiting_on].filter(Boolean).join("/") : "nothing");
const last = (id: string): string => say(of(id).at(-1));
const dones = (id: string): Report[] => of(id).filter((r) => r.state === "done");
const becomes = (id: string, state: string, ms?: number): Promise<boolean> => until(() => last(id) === state, ms);
/** Still this after a full beat, so a stale report cannot pass for the answer. */
async function stays(id: string, state: string): Promise<boolean> {
  const before = of(id).length;
  await until(() => of(id).length >= before + 2, BEAT_MS * 4);
  const since = of(id).slice(before);
  return since.length >= 2 && since.every((r) => say(r) === state);
}
const logged = (id: string, text: string): number =>
  fs.readFileSync(LOG, "utf8").split("\n").filter((l) => l.includes(id) && l.includes(text)).length;

// --- the checks -------------------------------------------------------------

async function states(): Promise<void> {
  console.log("\n1. what a session says about itself");
  const id = await spawn();
  check("a spawn on a ticket reports working", await becomes(id, "working"), last(id));
  const first = of(id)[0];
  check("on its own ticket, as drydock, from this host, with the tracker token",
    first?.ticket === TICKET && first.source === "drydock" && first.host === os.hostname() && first.auth === "Bearer stub",
    JSON.stringify(first ?? null));
  check("and again on every beat", await stays(id, "working"));

  const held = gate(id, "one");
  check("a gate reports waiting on a permission", await becomes(id, "waiting/permission"), last(id));
  check("for as long as it is open", await stays(id, "waiting/permission"));
  await answer(id);
  await held;
  check("answering it reports working", await becomes(id, "working"), last(id));

  await hook(id, "stop");
  check("an ended turn reports waiting for the next", await becomes(id, "waiting/turn"), last(id));
  const ws = await attach(id);
  ws.input("\x1b[I");
  ws.input("half a promp");
  ws.input("\x1b[200~two\rlines\x1b[201~");
  check("looking at it or drafting a reply does not", await stays(id, "waiting/turn"), last(id));
  ws.input("\r");
  check("sending the reply reports working", await becomes(id, "working"), last(id));

  await hook(id, "stop");
  await becomes(id, "waiting/turn");
  const again = gate(id, "two");
  check("a gate after an ended turn wins", await becomes(id, "waiting/permission"), last(id));
  // Unanswered: a supervised gate is handed back to the CLI, which now asks itself.
  await again;
  check("a gate handed back to the terminal still waits", await stays(id, "waiting/permission"), last(id));
  ws.input("1");
  check("until it is answered there", await becomes(id, "working"), last(id));
  await gate(id, "three");
  await becomes(id, "waiting/permission");
  await hook(id, "posttooluse", { tool_name: "Bash", tool_input: { command: "three" }, tool_use_id: "t-three" });
  check("or its call has run", await becomes(id, "working"), last(id));
  ws.close();

  await kill(id);
  check("a kill reports done", await until(() => dones(id).length > 0), last(id));
  const count = of(id).length;
  await sleep(BEAT_MS * 2.5);
  check("once, and nothing after it", dones(id).length === 1 && of(id).length === count, `${of(id).length - count} more`);
  check("without claiming a comment", dones(id).length === 1 && !dones(id)[0]?.ending_commented);

  const quits = await spawn();
  await becomes(quits, "working");
  leave(quits);
  check("an exit nobody asked for reports done", await until(() => dones(quits).length === 1), last(quits));
}

async function nothing(): Promise<void> {
  console.log("\n2. who says nothing");
  const agent = await spawn();
  const none = await spawn({ ticket: undefined });
  const shell = await spawn({ command: "shell" });
  await becomes(agent, "working");
  await stays(agent, "working");
  check("a session with no ticket", of(agent).length > 2 && of(none).length === 0);
  check("a plain shell, even on a ticket", of(agent).length > 2 && of(shell).length === 0);
  for (const id of [agent, none, shell]) await kill(id);
  await until(() => dones(agent).length === 1);
  await sleep(300);
  check("nor when they end", dones(agent).length === 1 && of(none).length + of(shell).length === 0);
}

async function endings(): Promise<void> {
  console.log("\n3. a run with its own comment");
  const auto = { autonomous: true, acceptGates: true };
  const id = await spawn(auto);
  check("an unattended run reports the same way", await becomes(id, "working"), last(id));
  commentMode = "slow";
  const before = comments.length;
  leave(id);
  await until(() => dones(id).length === 1, 5_000);
  check("its ending says the comment covers it", dones(id)[0]?.ending_commented === true, JSON.stringify(dones(id)[0] ?? null));
  check("after the comment is on the ticket", comments.length === before + 1 && (dones(id)[0]?.at ?? 0) >= comments[before].at);

  commentMode = "fail";
  const failed = await spawn(auto);
  await becomes(failed, "working");
  leave(failed);
  await until(() => dones(failed).length === 1, 5_000);
  check("a comment that failed is not claimed", dones(failed).length === 1 && !dones(failed)[0].ending_commented);

  commentMode = "ok";
  const handed = await spawn(auto);
  await becomes(handed, "working");
  const n = comments.length;
  await hook(handed, "stop");
  await until(() => comments.length === n + 1);
  await kill(handed);
  await until(() => dones(handed).length === 1);
  check("one that commented when it handed back its turn is not announced again",
    comments.length === n + 1 && dones(handed)[0]?.ending_commented === true, JSON.stringify(dones(handed)[0] ?? null));

  // The CLI dies by itself after the turn it handed back, and that comment is lost.
  const crashed = await spawn(auto);
  await becomes(crashed, "working");
  await hook(crashed, "stop");
  await until(() => comments.length === n + 2);
  commentMode = "fail";
  fs.writeFileSync(`${VERIFY}/exit-${crashed}`, "1");
  await until(() => dones(crashed).length === 1);
  commentMode = "ok";
  check("but a failure after that is, if its own comment is lost", dones(crashed).length === 1 && !dones(crashed)[0].ending_commented);

  const taken = await spawn(auto);
  await becomes(taken, "working");
  await hook(taken, "stop");
  await until(() => comments.length === n + 3);
  await post(`${api}/api/sessions/${taken}/autonomy`, { autonomous: false });
  await kill(taken);
  await until(() => dones(taken).length === 1);
  check("unless somebody took it over since", comments.length === n + 3 && dones(taken).length === 1 && !dones(taken)[0].ending_commented);

  const stopped = await spawn(auto);
  await becomes(stopped, "working");
  await kill(stopped);
  await until(() => dones(stopped).length === 1);
  check("one stopped by hand, which gets no comment, claims none",
    comments.length === n + 3 && dones(stopped).length === 1 && !dones(stopped)[0].ending_commented);
}

async function restart(daemon: ChildProcess): Promise<ChildProcess> {
  console.log("\n4. a daemon restart");
  const busy = await spawn();
  const waiting = await spawn();
  const gone = await spawn();
  const commented = await spawn({ autonomous: true, acceptGates: true });
  const broke = await spawn({ autonomous: true, acceptGates: true });
  const unheard = await spawn({ autonomous: true, acceptGates: true });
  const later = await spawn({ autonomous: true, acceptGates: true });
  for (const id of [busy, waiting, gone, commented, broke, unheard, later]) await becomes(id, "working");
  await hook(waiting, "stop");
  const n = comments.length;
  await hook(commented, "stop");
  await hook(broke, "stop");
  await hook(later, "stop");
  await until(() => comments.length === n + 3);
  await becomes(waiting, "waiting/turn");
  await sleep(200);
  await stop(daemon);
  const all = [busy, waiting, gone, commented, broke, unheard, later];
  const heard = all.every((id) => of(id).length > 0);
  check("stopping the daemon ends no session", heard && all.every((id) => dones(id).length === 0));
  for (const id of [gone, commented, unheard]) leave(id);
  fs.writeFileSync(`${VERIFY}/exit-${broke}`, "1");
  // The socket outlives the exit record by a moment, and a daemon that finds one
  // adopts the session as running. Those are two paths, and this is the other one.
  const down = (id: string): boolean =>
    fs.existsSync(`${SESSIONS}${id}.exit.json`) && !fs.readdirSync(SESSIONS).some((f) => f.endsWith(".sock") && id.startsWith(f.slice(0, -5)));
  if (!(await until(() => [gone, commented, broke, unheard].every(down), 5_000))) throw new Error("they never went down");
  const at = reports.length;
  const next = await start();
  check("a surviving session goes on under the same ref", await until(() => reports.slice(at).some((r) => r.session_ref === busy)));
  check("and keeps beating", await stays(busy, "working"), last(busy));
  check("one that was waiting is still waiting", await stays(waiting, "waiting/turn"), last(waiting));
  check("one that ended while nobody was there is reported done", await until(() => dones(gone).length === 1), last(gone));
  await until(() => dones(commented).length === 1 && dones(unheard).length === 1);
  check("so is a run whose handoff was already written, comment and all",
    dones(commented)[0]?.ending_commented === true, JSON.stringify(dones(commented)[0] ?? null));
  await until(() => dones(broke).length === 1);
  check("but one that failed since is not covered by that comment",
    dones(broke).length === 1 && !dones(broke)[0].ending_commented, JSON.stringify(dones(broke)[0] ?? null));
  check("and one that gets its comment only now", comments.length === n + 4 && dones(unheard)[0]?.ending_commented === true,
    `${comments.length - n} comments, ${JSON.stringify(dones(unheard)[0] ?? null)}`);
  leave(later);
  await until(() => dones(later).length === 1);
  check("a run that commented before the restart does not comment twice",
    comments.length === n + 4 && dones(later)[0]?.ending_commented === true, `${comments.length - n} comments`);
  await kill(busy);
  await kill(waiting);
  check("an adopted session's kill reports done", await until(() => dones(busy).length === 1 && dones(waiting).length === 1));
  return next;
}

async function trouble(): Promise<void> {
  console.log("\n5. a tracker that is in trouble");
  mode = "hang";
  const t0 = Date.now();
  const slow = await spawn();
  const took = Date.now() - t0;
  check("a tracker that never answers does not delay a spawn", took < 2_000 && await until(() => of(slow).length > 0), `${took}ms`);
  const held = gate(slow, "slow");
  await until(async () => (await info(slow))?.pendingPermissions === 1);
  const t1 = Date.now();
  await answer(slow);
  await held;
  check("nor a gate", of(slow).length > 0 && Date.now() - t1 < 1_000, `${Date.now() - t1}ms`);
  await sleep(BEAT_MS * 2);
  check("and reports do not pile up behind it", of(slow).length === 1, `${of(slow).length}`);
  mode = "ok";
  check("it is heard again once the first gives up", await becomes(slow, "working", 8_000) && await until(() => of(slow).at(-1)?.status === 200, 8_000));

  mode = 503;
  const n = of(slow).length;
  await until(() => of(slow).length >= n + 3, 5_000);
  check("an outage is logged once, not once a beat", of(slow).length >= n + 3 && logged(slow, "could not report presence") === 2,
    `${logged(slow, "could not report presence")} lines (the hang was the other)`);
  const other = await spawn();
  await until(() => of(other).length > 0);
  await kill(other);
  await until(() => dones(other).length === 1);
  await sleep(300);
  mode = "ok";
  check("an ending it missed is sent again", await until(() => dones(other).length === 2 && dones(other)[1].status === 200, 8_000));

  const row = `${TICKET}:${slow}`;
  ended.add(row);
  await until(() => of(slow).some((r) => r.status === 409));
  check("a live session it thinks has ended says it is not", await until(() => of(slow).some((r) => r.resume && r.status === 200)));
  const m = of(slow).length;
  await stays(slow, "working");
  check("and says so only once", of(slow).length > m && of(slow).slice(m).every((r) => !r.resume));

  for (const refusal of [401, 403, 404] as const) {
    mode = refusal;
    const id = await spawn();
    await until(() => of(id).length > 0);
    await sleep(BEAT_MS * 2);
    // On the 403: /healthz forgives a 404, which would hide this.
    if (refusal === 403) {
      const health = (await (await fetch(`${api}/healthz`)).json()) as { tracker?: { state?: string } };
      check("a refusal does not make the tracker look down", of(id).length > 0 && health.tracker?.state !== "degraded", health.tracker?.state);
    }
    const held = gate(id, "r");
    await until(async () => (await info(id))?.pendingPermissions === 1);
    await answer(id);
    await held;
    await kill(id);
    await sleep(300);
    check(`a ${refusal} is logged once and the session is left out from then on`,
      of(id).length === 1 && logged(id, "refused a presence report") === 1, `${of(id).length} sent`);
  }

  mode = 400;
  const bad = await spawn();
  await until(() => of(bad).length >= 3, 5_000);
  await kill(bad);
  await until(() => dones(bad).length > 0);
  check("a report it calls malformed is dropped, not retried",
    of(bad).length >= 3 && logged(bad, "could not report presence") === 1 && dones(bad).length === 1);
  mode = "ok";
  await kill(slow);
}

async function quiet(name: string, env: Record<string, string>): Promise<void> {
  const daemon = await start(env);
  const n = reports.length;
  const id = await spawn({ autonomous: true, acceptGates: true });
  await hook(id, "stop");
  await sleep(BEAT_MS * 2);
  await kill(id);
  await until(async () => !(await info(id)));
  await sleep(300);
  check(name, reports.length === n, `${reports.length - n} reports`);
  await stop(daemon);
}

async function giveUp(): Promise<void> {
  console.log("\n7. an ending nobody will take");
  type Reporter = new (tracker: unknown, opts: object) => { changed(session: unknown): void };
  const file = path.join(ROOT, "daemon/src/presence.ts");
  if (!fs.existsSync(file)) return check("stops being retried", false, "no reporter");
  const { PresenceReporter } = (await import(file)) as { PresenceReporter: Reporter };
  let calls = 0;
  const tracker = { capabilities: { presence: true }, presence: async () => (calls++, Promise.reject(new Error("down"))) };
  const session = { id: "gone", ticket: TICKET, running: false, reportsPresence: true };
  new PresenceReporter(tracker, { heartbeatMs: 50, retryMs: 50, retryForMs: 400 }).changed(session);
  await sleep(900);
  const settled = calls;
  await sleep(600);
  check("stops being retried", settled > 1 && settled < 6 && calls === settled, `${settled} then ${calls}`);

  calls = 0;
  const never = { ...session, outcomePosting: new Promise(() => {}) };
  new PresenceReporter(tracker, { heartbeatMs: 50, retryMs: 50, retryForMs: 0, commentWaitMs: 200 }).changed(never);
  await sleep(100);
  const early = calls;
  await sleep(300);
  check("and does not wait for ever on a comment", early === 0 && calls === 1, `${early} then ${calls}`);
}

try {
  await new Promise<void>((resolve) => stub.listen(STUB, "127.0.0.1", resolve));
  let daemon = await start();
  await states();
  await nothing();
  await endings();
  daemon = await restart(daemon);
  await trouble();
  await stop(daemon);
  console.log("\n6. daemons that report nothing");
  const heard = reports.length > 0;
  await quiet("jira", { DRYDOCK_TRACKER: "jira", DRYDOCK_JIRA_URL: `http://127.0.0.1:${STUB}`, DRYDOCK_JIRA_TOKEN: "stub" });
  await quiet("fixture", { DRYDOCK_TRACKER: "fixture" });
  await quiet("a heartbeat of 0", { DRYDOCK_PRESENCE_HEARTBEAT_MS: "0" });
  await giveUp();
  check("every report kept to the contract", heard && problems.length === 0, [...new Set(problems)].join("; "));
} finally {
  for (const daemon of daemons) await stop(daemon, "SIGKILL");
  reap();
  stub.closeAllConnections();
  stub.close();
  if (failures && process.env.KEEP) console.log(`kept ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
