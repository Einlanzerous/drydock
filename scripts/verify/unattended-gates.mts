// DRY-96: an unattended run in a mode that asks takes a confirmation.
//
// `POST /api/sessions` refuses one with 422 `mode_asks` unless it says
// `acceptGates`, going by the mode the CLI will really be in, and the handoff
// names that mode.
//
// The stand-in `claude` takes its mode from its flags the way the real one does
// and runs the hooks out of the `--settings` file it was handed, so the daemon's
// route, gate timer and handoff are all on the path. Section 6 asks a real
// `claude` what mode the same flags put it in: the prompt is blocked by the
// hook that reads the mode, so no model is called and nothing is billed.
//
// RIG — nothing to start by hand:
//   (cd daemon && node --import tsx ../scripts/verify/unattended-gates.mts)
// Ports 4470 and 4471; PORT / PORT2 override. STUB_ONLY=1 skips section 6.
// REAL_CWD (default: this checkout) must be a directory the CLI already trusts.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>;
// the README has the counts.
import { type ChildProcess, execFileSync, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const REAL_CWD = process.env.REAL_CWD ?? path.resolve(HERE, "../..");
/** Turned down from an hour (CLAUDE.md trap 1). */
const GATE_MS = 4_000;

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
for (const dir of ["bin", "tmp", "cwd", "repo"]) fs.mkdirSync(`${VERIFY}/${dir}`);
const git = (...args: string[]): string => execFileSync("git", ["-C", `${VERIFY}/repo`, ...args], { encoding: "utf8" });
git("init", "-q", "-b", "main");
git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");

// One Bash call through the PreToolUse hook, then it exits 0 once answered.
fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const argv = process.argv.slice(2);
const opt = (name) => argv.filter((a) => a.startsWith(name + "=")).map((a) => a.slice(name.length + 1)).pop();
let mode = "default", bypass = false;
for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
  if (argv[i] === "--dangerously-skip-permissions") bypass = true;
  else if (argv[i] === "--permission-mode") mode = argv[++i];
  else if (argv[i].startsWith("--permission-mode=")) mode = argv[i].slice(18);
}
if (mode === "manual") mode = "default";
if (bypass) mode = "bypassPermissions";
const settings = JSON.parse(fs.readFileSync(argv[argv.indexOf("--settings") + 1], "utf8"));
const hook = (event, tool, extra) => {
  const h = (settings.hooks[event] ?? []).find((e) => new RegExp("^(" + e.matcher + ")$").test(tool));
  if (h) spawnSync("sh", ["-c", h.hooks[0].command], {
    input: JSON.stringify({ tool_name: tool, tool_input: { command: "echo hi" }, tool_use_id: "toolu_" + tool, ...extra }),
  });
};
if (!argv.includes("--stub-silent")) hook("PreToolUse", "Bash", { permission_mode: opt("--stub-report") ?? mode });
// A subagent, in a mode of its own.
if (opt("--stub-subagent")) hook("PreToolUse", "Read", { permission_mode: opt("--stub-subagent"), agent_id: "sub" });
const stay = opt("--stub-stay");
if (stay) setTimeout(() => process.exit(0), Number(stay));
else setTimeout(() => process.exit(0), 200);
`,
  { mode: 0o755 },
);

const daemons = new Set<ChildProcess>();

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

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 8_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn().catch(() => undefined);
    if (got) return got;
    if (Date.now() > end) return undefined;
    await sleep(100);
  }
}

interface Answer {
  status: number;
  json: { code?: string; permissionMode?: string; timeoutMs?: number; error?: string } & Partial<SpawnResponse>;
}

/** What the shell's event stream said: the gate each session has open, and how it ended. */
interface Heard {
  requestId?: string;
  endReason?: string;
}

class Daemon {
  readonly heard = new Map<string, Heard>();
  private stream?: AbortController;
  readonly api: string;
  readonly log: string;
  private child?: ChildProcess;
  constructor(readonly port: number, readonly hostMode: string) {
    this.api = `http://127.0.0.1:${port}`;
    this.log = `${VERIFY}/daemon-${port}.log`;
  }

  async start(): Promise<void> {
    const up = () => fetch(`${this.api}/healthz`).then(() => true, () => false);
    // Refuse a port somebody else is on: the checks would run against THEIR daemon.
    if (await up()) throw new Error(`something already answers on :${this.port}`);
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")));
    const child = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
      cwd: path.join(ROOT, "daemon"),
      env: {
        ...clean,
        // Empty rather than absent: a key left unset is one `.env` fills in.
        DRYDOCK_DATABASE_URL: "",
        DRYDOCK_MULTI_USER: "",
        DRYDOCK_AUTH_PASSWORD: "",
        DRYDOCK_AUTH_PASSWORD_HASH: "",
        PATH: `${VERIFY}/bin:${process.env.PATH}`,
        TMPDIR: `${VERIFY}/tmp`,
        DRYDOCK_PORT: String(this.port),
        DRYDOCK_HOST: "127.0.0.1",
        DRYDOCK_TRACKER: "fixture",
        DRYDOCK_SESSIONS_DIR: `${VERIFY}/sessions-${this.port}/`,
        DRYDOCK_STATE_FILE: `${VERIFY}/state-${this.port}.json`,
        DRYDOCK_LOG_FILE: this.log,
        DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
        DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
        DRYDOCK_AUTONOMOUS_PERMISSION_MODE: this.hostMode,
        DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS: String(GATE_MS),
      },
      stdio: "ignore",
    });
    this.child = child;
    daemons.add(child);
    for (let i = 0; i < 150; i++) {
      if (await up()) return this.listen();
      if (child.exitCode !== null) break;
      await sleep(200);
    }
    throw new Error(`daemon on :${this.port} never came up — see ${VERIFY}`);
  }

  private async listen(): Promise<void> {
    this.stream = new AbortController();
    const res = await fetch(`${this.api}/api/events`, { signal: this.stream.signal });
    void (async () => {
      let text = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        text += Buffer.from(chunk).toString("utf8");
        const lines = text.split("\n");
        text = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const id = /"sessionId":"([^"]+)"/.exec(line)?.[1];
          if (!id) continue;
          const seen = this.heard.get(id) ?? {};
          seen.requestId = /"requestId":"([^"]+)"/.exec(line)?.[1] ?? seen.requestId;
          seen.endReason = /"endReason":"([^"]+)"/.exec(line)?.[1] ?? seen.endReason;
          this.heard.set(id, seen);
        }
      }
    })().catch(() => {});
  }

  /** How the session ended, once it has. Never read off the exit code (trap 2). */
  ended(id: string, ms?: number): Promise<string | undefined> {
    return until(async () => this.heard.get(id)?.endReason, ms);
  }

  async stop(): Promise<void> {
    this.stream?.abort();
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((r) => child.once("exit", r));
    child.kill();
    await gone;
  }

  async post(url: string, body: unknown): Promise<Answer> {
    const res = await fetch(`${this.api}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Answer["json"] };
  }

  launch(body: Record<string, unknown>): Promise<Answer> {
    return this.post("/api/sessions", { command: "claude", cwd: `${VERIFY}/cwd`, ...body });
  }

  async spawn(body: Record<string, unknown>): Promise<string> {
    const res = await this.launch(body);
    if (!res.json.session) throw new Error(`spawn failed: ${JSON.stringify(res)}`);
    return res.json.session.id;
  }

  async sessions(): Promise<SessionInfo[]> {
    return ((await (await fetch(`${this.api}/api/sessions`)).json()) as SessionsResponse).sessions;
  }

  async info(id: string): Promise<SessionInfo | undefined> {
    return (await this.sessions()).find((s) => s.id === id);
  }

  kill(id: string): Promise<Answer> {
    return this.post(`/api/sessions/${id}/kill`, {});
  }

  logged(text: string, id?: string): string[] {
    return fs
      .readFileSync(this.log, "utf8")
      .split("\n")
      .filter((l) => l.includes(text) && (!id || l.includes(id)));
  }
}

/** The handoff naming this session, once one has been written. */
async function handoff(id: string): Promise<string> {
  const found = await until(async () => {
    const dir = `${VERIFY}/runs`;
    for (const file of fs.readdirSync(dir)) {
      const text = fs.readFileSync(`${dir}/${file}`, "utf8");
      if (text.includes(`- Session: ${id}`)) return text;
    }
    return undefined;
  });
  // The header alone: the transcript below it is not what is being asserted.
  return found?.split("## Transcript")[0] ?? "";
}
/** What the handoff says of `auto` and `bypassPermissions` (DRY-126). */
const RARELY = "asks only when the CLI or your `ask` rules say so";
const modeLines = (text: string): string =>
  text.split("\n").filter((l) => /^- (Permission mode|Last reported)/.test(l)).join(" | ");

/** Both spellings of the flag. */
const spellings = (mode: string): string[][] => [["--permission-mode", mode], [`--permission-mode=${mode}`]];

const a = new Daemon(Number(process.env.PORT ?? 4470), "manual");
const b = new Daemon(Number(process.env.PORT2 ?? 4471), "acceptEdits");

// --- scenarios --------------------------------------------------------------

async function refusals(): Promise<void> {
  console.log("1. refused, and nothing made");
  const cases: [string, Daemon, Record<string, unknown>, string][] = [
    ["field manual", a, { permissionMode: "manual" }, "manual"],
    ["field acceptEdits", a, { permissionMode: "acceptEdits" }, "acceptEdits"],
    ["host default manual", a, {}, "manual"],
    ["host default acceptEdits", b, {}, "acceptEdits"],
    ["acceptGates: false", a, { acceptGates: false }, "manual"],
    ['acceptGates: "true"', a, { acceptGates: "true" }, "manual"],
    ["a flag after -- is the prompt", a, { args: ["--", "--dangerously-skip-permissions"] }, "manual"],
  ];
  for (const mode of ["manual", "acceptEdits", "default", "plan"]) {
    for (const args of spellings(mode)) {
      // `auto` in the field, so only reading `args` can refuse it.
      cases.push([`args ${args.join(" ")}`, a, { permissionMode: "auto", args }, mode === "default" ? "manual" : mode]);
    }
  }
  for (const [label, daemon, body, mode] of cases) {
    const branches = git("branch", "--list");
    const res = await daemon.launch({ autonomous: true, ticket: "DRY-1", cwd: `${VERIFY}/repo`, ...body });
    const j = res.json;
    check(
      `${label}: 422 mode_asks, ${mode}`,
      res.status === 422 && j.code === "mode_asks" && j.permissionMode === mode && j.timeoutMs === GATE_MS &&
        !!j.error?.includes(mode) && j.error.includes("4s"),
      `${res.status} ${JSON.stringify(j).slice(0, 200)}`,
    );
    const made = (await daemon.sessions()).length;
    const trees = git("worktree", "list").trim().split("\n").length;
    check(
      `${label}: no session, worktree or branch`,
      made === 0 && trees === 1 && git("branch", "--list") === branches,
      `sessions=${made} worktrees=${trees}`,
    );
    // Leave the next case a clean slate even against a daemon that started one.
    if (j.session) await daemon.kill(j.session.id);
    if (trees > 1) {
      git("worktree", "remove", "--force", git("worktree", "list").trim().split("\n")[1].split(" ")[0]);
      git("branch", "-D", "agent/DRY-1");
    }
    await until(async () => (await daemon.sessions()).every((s) => s.status === "exited"));
    for (const s of await daemon.sessions()) await daemon.kill(s.id);
  }
  const refused = a.logged("refused an unattended run");
  check(
    "the refusal is logged with ticket, mode and timeout",
    refused.some((l) => l.includes("DRY-1") && l.includes("acceptEdits") && l.includes(String(GATE_MS))),
    refused[0]?.slice(0, 200) ?? "no line",
  );
}

async function accepted(): Promise<void> {
  console.log("2. acceptGates starts it, and says so");
  for (const mode of ["manual", "acceptEdits"]) {
    const res = await a.launch({ autonomous: true, permissionMode: mode, acceptGates: true, args: ["--stub-stay=60000"] });
    const id = res.json.session?.id ?? "";
    check(`${mode}: 201`, res.status === 201, String(res.status));
    const line = a.logged("session spawned", id)[0] ?? "";
    check(`${mode}: the spawn line says gates were accepted`, line.includes("acceptGates"), line.slice(0, 200));
    await a.kill(id);
  }
  const res = await a.launch({ autonomous: true, ticket: "DRY-2", cwd: `${VERIFY}/repo`, acceptGates: true });
  check("on a ticket it makes the worktree", !!res.json.session?.worktree, res.json.session?.worktree ?? "none");
  const id = await a.spawn({ autonomous: true, permissionMode: "auto", acceptGates: true });
  check("ignored, and not logged, on a launch that doesn't ask", !(a.logged("session spawned", id)[0] ?? "").includes("acceptGates"));
}

async function unaffected(): Promise<void> {
  console.log("3. everything else starts as before");
  const cases: [string, Record<string, unknown>][] = [
    ...["auto", "bypassPermissions", "dontAsk"].map(
      (m): [string, Record<string, unknown>] => [`unattended ${m}`, { autonomous: true, permissionMode: m }],
    ),
    ...["manual", "acceptEdits", "auto", "bypassPermissions", "dontAsk"].map(
      (m): [string, Record<string, unknown>] => [`supervised ${m}`, { permissionMode: m }],
    ),
    ["supervised, plan in args", { args: ["--permission-mode", "plan"] }],
    ["unattended, not claude", { autonomous: true, command: "/bin/sh", args: ["-c", "sleep 30"] }],
    ["unattended, args say auto", { autonomous: true, args: ["--permission-mode", "auto"] }],
    ["unattended, args say dontAsk last", { autonomous: true, args: ["--permission-mode=plan", "--permission-mode=dontAsk"] }],
    ["unattended, skip-permissions flag", { autonomous: true, args: ["--dangerously-skip-permissions"] }],
    ["unattended, skip beats a later mode", { autonomous: true, args: ["--dangerously-skip-permissions", "--permission-mode", "plan"] }],
  ];
  for (const [label, body] of cases) {
    const res = await a.launch(body);
    check(`${label}: 201`, res.status === 201, `${res.status} ${res.json.code ?? ""}`);
    if (res.json.session) await a.kill(res.json.session.id);
  }
}

async function gates(): Promise<void> {
  console.log("4. the gate and how the run ends");
  for (const mode of ["manual", "acceptEdits"]) {
    const lost = await a.spawn({ autonomous: true, permissionMode: mode, acceptGates: true, args: ["--stub-stay=60000"] });
    check(`${mode}: a gate is raised`, !!(await until(async () => (await a.info(lost))?.pendingPermissions === 1)));
    const ended = await a.ended(lost, GATE_MS + 8_000);
    const info = await a.info(lost);
    check(`${mode}: unanswered, failure is set`, !!info?.failure, info?.failure?.reason ?? "none");
    check(`${mode}: unanswered, endReason is failed`, ended === "failed", ended ?? "no exit heard");

    const kept = await a.spawn({ autonomous: true, permissionMode: mode, acceptGates: true });
    const requestId = await until(async () => a.heard.get(kept)?.requestId);
    const answered =
      !!requestId && (await a.post(`/api/sessions/${kept}/permission`, { requestId, decision: "allow" })).status === 200;
    const done = await a.ended(kept);
    check(
      `${mode}: answered in time, it finishes`,
      answered && done === "finished" && !(await a.info(kept))?.failure,
      done ?? "no exit heard",
    );
  }
  for (const mode of ["auto", "bypassPermissions", "dontAsk"]) {
    const id = await a.spawn({ autonomous: true, permissionMode: mode });
    const ended = await a.ended(id);
    check(
      `${mode}: no gate, and it finishes`,
      !a.heard.get(id)?.requestId && ended === "finished" && !(await a.info(id))?.failure,
      ended ?? "no exit heard",
    );
  }
  const desk = await a.spawn({ permissionMode: "manual", args: ["--stub-stay=60000"] });
  check("supervised manual still gates", !!(await until(async () => (await a.info(desk))?.pendingPermissions === 1)));
  await a.kill(desk);
}

async function handoffs(): Promise<void> {
  console.log("5. the handoff names the mode");
  const run = async (body: Record<string, unknown>): Promise<string> =>
    modeLines(await handoff(await a.spawn({ autonomous: true, ...body })));

  let lines = await run({ permissionMode: "auto" });
  check("auto: named, asks only now and then", lines === `- Permission mode: auto (${RARELY})`, lines);
  lines = await run({ permissionMode: "manual", acceptGates: true, args: ["--stub-silent"] });
  check("manual: named, asks", lines === "- Permission mode: manual (asks before commands)", lines);
  lines = await run({ permissionMode: "auto", acceptGates: true, args: ["--permission-mode=plan", "--stub-silent"] });
  check("set in args: the args' mode", lines === "- Permission mode: plan (asks before commands)", lines);
  lines = await run({ permissionMode: "acceptEdits", acceptGates: true, args: ["--stub-report=auto"] });
  check(
    "a hook reported another mode: both",
    lines === `- Permission mode: acceptEdits (asks before commands and edits outside its directory) | - Last reported by the CLI: auto (${RARELY})`,
    lines,
  );
  lines = await run({ permissionMode: "auto", args: ["--stub-subagent=plan"] });
  check("a subagent's mode is not the session's", lines === `- Permission mode: auto (${RARELY})`, lines);
  const sh = await a.spawn({ autonomous: true, command: "/bin/sh", args: ["-c", "true"] });
  const other = await handoff(sh);
  check("not claude: no mode line", other.includes("- Command:") && modeLines(other) === "", modeLines(other));

  // Across a restart: once for a run still going, once for one that ended
  // while the daemon was down.
  const args = (ms: number): string[] => ["--stub-report=dontAsk", `--stub-stay=${ms}`];
  const going = await a.spawn({ autonomous: true, permissionMode: "auto", args: args(60_000) });
  const gone = await a.spawn({ autonomous: true, permissionMode: "auto", args: args(2_500) });
  for (const id of [going, gone]) await until(async () => a.logged("not started with", id).length > 0);
  await a.stop();
  await sleep(3_500);
  await a.start();
  await a.kill(going);
  const want = `- Permission mode: auto (${RARELY}) | - Last reported by the CLI: dontAsk (never asks)`;
  lines = modeLines(await handoff(going));
  check("after a restart, the reported mode survives", lines === want, lines);
  lines = modeLines(await handoff(gone));
  check("also for a run that ended meanwhile", lines === want, lines);
}

/** The little of node-pty used here; it is the daemon's dependency, not this project's. */
interface Pty {
  spawn(
    file: string,
    args: string[],
    opts: { cwd: string; env: Record<string, string>; cols: number; rows: number },
  ): { onData(fn: (data: string) => void): void; write(data: string): void; kill(signal?: string): void };
}

/**
 * What a real `claude` calls the mode those flags put it in.
 *
 * A flag about skipping permissions makes an interactive CLI ask a person to
 * accept bypass mode, on a host that never has. Nothing here answers that: it
 * would be written to the user's settings. Those cases run with `-p`.
 */
async function realMode(pty: Pty, args: string[]): Promise<string> {
  const log = `${VERIFY}/real-hook.log`;
  fs.writeFileSync(log, "");
  const settings = `${VERIFY}/real-settings.json`;
  // Exit 2 blocks the prompt, so no model is called.
  fs.writeFileSync(
    settings,
    JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `cat >> ${log}; exit 2` }] }] } }),
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith("DRYDOCK_") && !/^(CLAUDECODE|CLAUDE_CODE_(SESSION_ID|CHILD_SESSION|ENTRYPOINT))$/.test(k),
    ),
  ) as Record<string, string>;
  // The daemon's own argument order: its mode first, the caller's args after.
  const print = args.some((arg) => arg.includes("dangerously"));
  const child = pty.spawn(
    "claude",
    [
      ...(print ? ["-p", "hi"] : []),
      "--settings", settings, "--permission-mode", "default", ...args, "--model", "haiku", "--strict-mcp-config",
    ],
    { cwd: REAL_CWD, env, cols: 100, rows: 40 },
  );
  let screen = "";
  child.onData((d) => (screen += d));
  try {
    for (let i = 0; i < 20; i++) {
      await sleep(1_500);
      const found = /"permission_mode":"([^"]+)"/.exec(fs.readFileSync(log, "utf8"));
      if (found) return found[1];
      if (print) continue;
      child.write("hi");
      await sleep(300);
      child.write("\r");
    }
    return `no report: ${screen.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").slice(-200)}`;
  } finally {
    child.kill("SIGKILL");
  }
}

async function real(): Promise<void> {
  const pty = createRequire(path.join(ROOT, "daemon/package.json"))("node-pty") as Pty;
  console.log(`6. against the real CLI, ${execFileSync("claude", ["--version"], { encoding: "utf8" }).trim()}`);
  const cases: string[][] = [
    [],
    ["--permission-mode", "auto"],
    ["--permission-mode=acceptEdits"],
    ["--permission-mode", "plan", "--permission-mode=dontAsk"],
    ["--permission-mode=auto", "--permission-mode", "manual"],
    ["--dangerously-skip-permissions"],
    ["--dangerously-skip-permissions", "--permission-mode", "plan"],
    ["--permission-mode=acceptEdits", "--dangerously-skip-permissions"],
    ["--allow-dangerously-skip-permissions"],
  ];
  for (const args of cases) {
    const reported = await realMode(pty, args);
    const res = await a.launch({ autonomous: true, args: [...args, "--stub-silent"] });
    const asks = !["auto", "bypassPermissions", "dontAsk"].includes(reported);
    const agrees = asks
      ? res.status === 422 && res.json.permissionMode === (reported === "default" ? "manual" : reported)
      : res.status === 201;
    check(
      `${args.join(" ") || "(no flag of its own)"}: the CLI says ${reported.slice(0, 200)}, and the daemon agrees`,
      /^\w+$/.test(reported) && agrees,
      `${res.status} ${res.json.permissionMode ?? ""}`,
    );
    if (res.json.session) await a.kill(res.json.session.id);
  }
}

try {
  await a.start();
  await b.start();
  await refusals();
  await accepted();
  await unaffected();
  await gates();
  await handoffs();
  if (!process.env.STUB_ONLY) await real();
} finally {
  for (const daemon of [a, b]) await daemon.stop();
  for (const child of daemons) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  reap();
  if (failures && process.env.KEEP) console.log(`kept ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
