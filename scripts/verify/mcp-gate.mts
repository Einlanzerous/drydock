// DRY-113, DRY-119: a call that would prompt raises a Drydock gate, whether it is
// an MCP tool or a built-in one the PreToolUse gate leaves out.
//
// Two tiers. The first starts a daemon with a `claude` that does nothing and
// RUNS THE HOOK COMMANDS from the settings file that daemon wrote, so the wiring
// is under test and nothing is billed. The second drives a real `claude` against
// stub-mcp.mts, because "a tool the user already allowed is not asked about" is
// the CLI's behaviour and only the CLI can show it. It makes a few short haiku
// calls; STUB_ONLY=1 skips it.
//
// RIG — nothing to start by hand:
//   (cd daemon && node --import tsx ../scripts/verify/mcp-gate.mts)
// Port 4520; PORT overrides. REAL_CWD (default: this checkout) must be a
// directory `claude` already trusts, or it stops at the trust dialog.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>.
// The README lists the measured counts.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4520);
const REAL_CWD = process.env.REAL_CWD ?? path.resolve(HERE, "../..");
const STUB_ONLY = process.env.STUB_ONLY === "1";
/** Short enough to wait out, long enough to answer inside. */
const GATE_MS = 4_000;
const REAL_GATE_MS = 20_000;
const TOOL = "mcp__stub__ping";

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
const SESSIONS = `${VERIFY}/sessions/`;
const LOG = `${VERIFY}/daemon.log`;
const MARKER = `${VERIFY}/ran.txt`;
const api = `http://127.0.0.1:${PORT}`;
for (const dir of ["bin", "tmp", "cwd"]) fs.mkdirSync(`${VERIFY}/${dir}`);
fs.writeFileSync(`${VERIFY}/bin/claude`, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });
fs.writeFileSync(
  `${VERIFY}/mcp.json`,
  JSON.stringify({ mcpServers: { stub: { command: "node", args: [path.join(HERE, "stub-mcp.mts"), MARKER] } } }),
);

const daemons = new Set<ChildProcess>();

async function start(stubCli: boolean, gateMs: number, autonomousMs = gateMs): Promise<ChildProcess> {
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
      ...(stubCli ? { PATH: `${VERIFY}/bin:${process.env.PATH}` } : {}),
      TMPDIR: `${VERIFY}/tmp`,
      DRYDOCK_PORT: String(PORT),
      DRYDOCK_HOST: "127.0.0.1",
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: SESSIONS,
      DRYDOCK_STATE_FILE: `${VERIFY}/state.json`,
      DRYDOCK_LOG_FILE: LOG,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
      DRYDOCK_PERMISSION_TIMEOUT_MS: String(gateMs),
      DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS: String(autonomousMs),
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  daemons.add(child);
  for (let i = 0; i < 150; i++) {
    if (await fetch(`${api}/healthz`).then(() => true, () => false)) return child;
    if (child.exitCode !== null) break;
    await sleep(200);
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

interface Row {
  id: string;
  tool: string;
  state: string;
  decidedBy?: string;
}

async function post(url: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await res.json()) as Record<string, unknown>;
}

async function spawn(body: Record<string, unknown> = {}): Promise<string> {
  const res = await post(`${api}/api/sessions`, { command: "claude", cwd: `${VERIFY}/cwd`, ...body });
  const id = (res as unknown as SpawnResponse).session?.id;
  if (!id) throw new Error(`spawn failed: ${JSON.stringify(res)}`);
  return id;
}

async function info(id: string): Promise<SessionInfo | undefined> {
  const json = (await (await fetch(`${api}/api/sessions`)).json()) as SessionsResponse;
  return json.sessions.find((s) => s.id === id);
}

async function rows(id: string): Promise<Row[]> {
  return ((await (await fetch(`${api}/api/sessions/${id}/tools`)).json()) as { calls?: Row[] }).calls ?? [];
}

const kill = (id: string) => post(`${api}/api/sessions/${id}/kill`, {});

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 3_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn().catch(() => undefined);
    if (got) return got;
    if (Date.now() > end) return undefined;
    await sleep(50);
  }
}

const gates = async (id: string): Promise<number> => (await info(id))?.pendingPermissions ?? 0;
const opens = (id: string, ms?: number) => until(async () => (await gates(id)) === 1, ms);
const closes = (id: string, ms?: number) => until(async () => (await gates(id)) === 0, ms);

/** The terminal, as a window attached to the session sees it. */
function attach(id: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/sessions/${id}/attach`);
  const seen = { requestId: "", output: "" };
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { type: string; data?: string; requestId?: string };
    if (message.data) seen.output += message.data;
    if (message.type === "permission-request") seen.requestId = message.requestId ?? "";
  };
  return {
    seen,
    ready: new Promise((resolve) => (ws.onopen = resolve)),
    input: (data: string) => ws.send(JSON.stringify({ type: "input", data })),
    answer: async (id: string, decision: string, always = false) => {
      await until(async () => seen.requestId !== "");
      await post(`${api}/api/sessions/${id}/permission`, { requestId: seen.requestId, decision, always });
    },
    close: () => ws.close(),
  };
}

// --- the hooks, as the CLI would run them -----------------------------------

interface Hook {
  timeout: number;
  command: string;
}
type Settings = { hooks: Record<string, { matcher?: string; hooks: Hook[] }[]> };

interface Meta {
  env: Record<string, string>;
  exec: { args: string[] };
}
const meta = (id: string): Meta => JSON.parse(fs.readFileSync(`${SESSIONS}${id}.json`, "utf8")) as Meta;

/** The settings file this session's CLI was started with, wherever it lives. */
function settingsOf(id: string): Settings {
  const { args } = meta(id).exec;
  return JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8")) as Settings;
}

/** Matching as Claude Code does it: a name list is exact, anything else a regex. */
const matches = (matcher: string | undefined, tool: string): boolean =>
  !matcher || (/^[\w|]+$/.test(matcher) ? matcher.split("|").includes(tool) : new RegExp(matcher).test(tool));

interface Running {
  process: ChildProcess;
  done: Promise<Record<string, unknown>>;
}

/**
 * Run every hook the session's settings register for this event and tool. With
 * none (the unpatched daemon), the answer is an empty object.
 */
function fire(id: string, event: string, tool: string, input: unknown, extra: object = {}): Running {
  const hook = (settingsOf(id).hooks[event] ?? []).filter((e) => matches(e.matcher, tool)).flatMap((e) => e.hooks);
  const session = meta(id);
  const child = spawnChild("/bin/sh", ["-c", hook.map((h) => h.command).join("\n") || "cat >/dev/null"], {
    env: { PATH: process.env.PATH, ...session.env, DRYDOCK_DAEMON_URL: api, DRYDOCK_SESSION_ID: id },
    // Its own group, so killing it takes the curl too, as the CLI's abort does.
    detached: true,
  });
  let out = "";
  child.stdout?.on("data", (chunk) => (out += chunk));
  child.stdin?.end(
    JSON.stringify({ hook_event_name: event, permission_mode: "default", tool_name: tool, tool_input: input, ...extra }),
  );
  const done = new Promise<Record<string, unknown>>((resolve) =>
    child.on("close", () => {
      try {
        resolve(JSON.parse(out || "{}") as Record<string, unknown>);
      } catch {
        resolve({ unparsed: out });
      }
    }),
  );
  return { process: child, done };
}

interface Decision {
  behavior?: string;
  message?: string;
  updatedInput?: unknown;
}
const decision = (out: Record<string, unknown>): Decision =>
  (out.hookSpecificOutput as { decision?: Decision } | undefined)?.decision ?? {};

/** A report hook, then the permission hook: the order the CLI runs them in. */
async function ask(id: string, note: string, extra: object = {}): Promise<Running> {
  await fire(id, "PreToolUse", TOOL, { note }, { tool_use_id: `toolu_${note}`, ...extra }).done;
  return fire(id, "PermissionRequest", TOOL, { note }, extra);
}

// --- tier one: the daemon's hooks, no CLI -----------------------------------

async function stubTier(): Promise<void> {
  let daemon = await start(true, GATE_MS);

  console.log("\n1. a supervised session");
  {
    const id = await spawn();
    const window = attach(id);
    await window.ready;

    const approved = fire(id, "PermissionRequest", TOOL, { note: "a" });
    check("a call about to prompt raises a gate", (await opens(id)) === true);
    await window.answer(id, "allow");
    const out = await approved.done;
    check("approving it answers the CLI with allow", decision(out).behavior === "allow", JSON.stringify(out));
    check("and the row says who", (await rows(id))[0]?.state === "approved" && (await rows(id))[0]?.decidedBy === "user");

    window.seen.requestId = "";
    const denied = fire(id, "PermissionRequest", TOOL, { note: "b" });
    await opens(id);
    await window.answer(id, "deny");
    const no = decision(await denied.done);
    check("denying it answers deny, with a message", no.behavior === "deny" && !!no.message, JSON.stringify(no));

    const unanswered = await fire(id, "PermissionRequest", TOOL, { note: "c" }).done;
    check(
      "a supervised timeout decides nothing",
      Object.keys(unanswered).length === 0 && (await rows(id))[0]?.state === "unanswered",
      JSON.stringify(unanswered),
    );

    const answered = fire(id, "PermissionRequest", TOOL, { note: "d" });
    await opens(id);
    await fire(id, "PostToolUse", TOOL, { note: "other" }).done;
    check("another call finishing leaves the gate", (await gates(id)) === 1);
    await fire(id, "PostToolUse", TOOL, { note: "d" }).done;
    check("its own call finishing closes it (answered in the terminal)", (await closes(id, 1_500)) === true && (await rows(id)).length === 4);
    await answered.done;

    const failing = fire(id, "PermissionRequest", TOOL, { note: "e" });
    await opens(id);
    await fire(id, "PostToolUseFailure", TOOL, { note: "e" }).done;
    check("so does its own call failing", (await closes(id, 1_500)) === true && (await rows(id))[0]?.state === "unanswered");
    await failing.done;

    const rejected = fire(id, "PermissionRequest", TOOL, { note: "f" });
    const raised = await opens(id);
    // Already gone where no hook is registered.
    if (rejected.process.pid && rejected.process.exitCode === null) process.kill(-rejected.process.pid, "SIGKILL");
    check("the CLI killing the hook closes the gate", raised === true && (await closes(id, 1_500)) === true);

    const dontAsk = await fire(id, "PermissionRequest", TOOL, { note: "g" }, { permission_mode: "dontAsk" }).done;
    check(
      "under dontAsk nothing is allowed and nothing is asked",
      Object.keys(dontAsk).length === 0 && (await rows(id)).length === 6 && (await gates(id)) === 0,
      `${(await rows(id)).length} rows`,
    );

    const none = (event: string, tool: string): boolean =>
      !(settingsOf(id).hooks[event] ?? []).some((e) => matches(e.matcher, tool));
    check("Bash gets no second gate", none("PermissionRequest", "Bash") && none("PostToolUse", "Bash"));
    check("an allowed MCP call costs a supervised session no hook before it", none("PreToolUse", TOOL));
    window.close();
    await kill(id);
  }

  console.log("\n2. an unattended run");
  {
    const id = await spawn({ autonomous: true });
    await fire(id, "PreToolUse", TOOL, { note: "quiet" }, { tool_use_id: "toolu_quiet" }).done;
    const quiet = await rows(id);
    check(
      "an allowed call is listed, ungated",
      quiet.length === 1 && quiet[0].tool === TOOL && quiet[0].state === "ungated" && !("target" in quiet[0]),
      JSON.stringify(quiet),
    );
    check("TaskCreate is not caught by the MCP matcher", !(settingsOf(id).hooks.PreToolUse ?? []).some((e) => matches(e.matcher, "TaskCreate")));

    const held = await ask(id, "loud");
    await opens(id);
    const list = await rows(id);
    check(
      "a gated call is one row, under its tool_use_id",
      list.length === 2 && list[0].id === "toolu_loud" && list[0].state === "waiting" && list[1].state === "ungated",
      JSON.stringify(list),
    );
    const out = decision(await held.done);
    check("unanswered, it is denied", out.behavior === "deny", JSON.stringify(out));
    const failed = await until(async () => (await info(id))?.failure);
    check("the run fails, naming the tool", failed?.reason.includes(TOOL) === true, failed?.reason);
    check("and a handoff is written", (await until(async () => (await info(id))?.handoff)) !== undefined);
  }

  {
    const id = await spawn({ autonomous: true });
    const window = attach(id);
    await window.ready;
    const first = await ask(id, "twin", {});
    await opens(id);
    const firstAsked = window.seen.requestId;
    await fire(id, "PreToolUse", TOOL, { note: "twin" }, { tool_use_id: "toolu_twin2" }).done;
    const second = fire(id, "PermissionRequest", TOOL, { note: "twin" });
    await until(async () => (await gates(id)) === 2 && window.seen.requestId !== firstAsked);
    await window.answer(id, "allow");
    await second.done;
    await fire(id, "PostToolUse", TOOL, { note: "twin" }, { tool_use_id: "toolu_twin2" }).done;
    check("one of two identical calls finishing leaves the other's gate", (await gates(id)) === 1);
    if (first.process.pid && first.process.exitCode === null) process.kill(-first.process.pid, "SIGKILL");
    await closes(id);

    window.seen.requestId = "";
    const always = await ask(id, "one");
    await opens(id);
    await window.answer(id, "allow", true);
    await always.done;
    const before = (await rows(id)).length;
    const again = await (await ask(id, "two")).done;
    const list = await rows(id);
    check(
      "an always-allowed call is one row too",
      decision(again).behavior === "allow" && list.length === before + 1 && list[0].id === "toolu_two" && list[0].decidedBy === "always-allow",
      JSON.stringify(list.slice(0, 2)),
    );
    window.close();
    await kill(id);
  }

  console.log("\n3. a gate held across a daemon restart");
  {
    const id = await spawn();
    const held = fire(id, "PermissionRequest", TOOL, { note: "across" });
    await opens(id);
    await stop(daemon);
    daemon = await start(true, GATE_MS);
    check("the hook asks the new daemon again", (await opens(id, 8_000)) === true);
    const list = await rows(id);
    check("on the same row", list.length === 1 && list[0].state === "waiting", JSON.stringify(list));
    const window = attach(id);
    await window.answer(id, "allow");
    check("and can be approved", decision(await held.done).behavior === "allow");
    window.close();
    await kill(id);
  }
  {
    const id = await spawn({ autonomous: true });
    const held = fire(id, "PermissionRequest", TOOL, { note: "alone" });
    await opens(id);
    await stop(daemon);
    daemon = await start(true, GATE_MS);
    const failed = await until(async () => (await info(id))?.failure, 12_000);
    check("and an unattended one, unanswered, still fails the run", failed?.reason.includes(TOOL) === true, failed?.reason ?? "no failure");
    await held.done;
  }

  console.log("\n4. the other tools that prompt");
  for (const autonomous of [false, true]) {
    const id = await spawn({ autonomous });
    const { hooks } = settingsOf(id);
    const hits = (event: string, tool: string): number => (hooks[event] ?? []).filter((e) => matches(e.matcher, tool)).length;
    const wrong = (tools: string[], want: number): string =>
      tools
        .flatMap((tool) => ["PermissionRequest", "PostToolUse", "PostToolUseFailure"].map((event) => [event, tool]))
        .filter(([event, tool]) => hits(event, tool) !== want)
        .map((pair) => pair.join(":"))
        .join(" ");
    const kind = autonomous ? "an unattended run" : "a supervised session";
    const others = ["WebSearch", "Read", "Glob", "Skill", "ExitPlanMode", "TaskCreate", "BashOutput", TOOL];
    check(`${kind} asks once about each of them`, wrong(others, 1) === "", wrong(others, 1));
    const gated = ["Bash", "Edit", "MultiEdit", "Write", "NotebookEdit", "WebFetch"];
    check("and not again about one the first gate has", wrong(gated, 0) === "" && gated.every((t) => hits("PreToolUse", t) === 1), wrong(gated, 0));
    check("nor about a question a gate can't answer", wrong(["AskUserQuestion"], 0) === "");
    await kill(id);
  }
  {
    const id = await spawn();
    const window = attach(id);
    await window.ready;

    const search = fire(id, "PermissionRequest", "WebSearch", { query: "a" });
    await opens(id);
    await window.answer(id, "allow");
    const plain = decision(await search.done);
    check("approving a search is a plain allow", plain.behavior === "allow" && !("updatedInput" in plain), JSON.stringify(plain));

    window.seen.requestId = "";
    const input = { plan: "# Do it", planFilePath: "/nowhere.md" };
    const plan = fire(id, "PermissionRequest", "ExitPlanMode", input, { permission_mode: "plan" });
    await opens(id);
    await window.answer(id, "allow");
    const approved = decision(await plan.done);
    check(
      "approving a plan hands it back, or the CLI ignores the answer",
      approved.behavior === "allow" && JSON.stringify(approved.updatedInput) === JSON.stringify(input),
      JSON.stringify(approved),
    );

    const answered = fire(id, "PermissionRequest", "ExitPlanMode", input);
    const raised = await opens(id);
    await fire(id, "PostToolUse", "ExitPlanMode", {}).done;
    check("a plan finishing with an empty input closes its gate", raised === true && (await closes(id, 1_500)) === true);
    await answered.done;

    const read = fire(id, "PermissionRequest", "Read", { file_path: "/etc/hostname" });
    await opens(id);
    await fire(id, "PostToolUse", "Read", {}).done;
    check("another tool still needs its input to match", (await gates(id)) === 1);
    await read.done;
    window.close();
    await kill(id);
  }
  {
    const id = await spawn({ autonomous: true });
    await fire(id, "PreToolUse", "WebSearch", { query: "b" }, { tool_use_id: "toolu_search" }).done;
    const held = fire(id, "PermissionRequest", "WebSearch", { query: "b" });
    await opens(id);
    const list = await rows(id);
    check("an unattended search is one row, waiting", list.length === 1 && list[0].id === "toolu_search" && list[0].state === "waiting", JSON.stringify(list));
    check("unanswered, it is denied", decision(await held.done).behavior === "deny");
    const failed = await until(async () => (await info(id))?.failure);
    check("and the run fails, naming it", failed?.reason.includes("WebSearch") === true, failed?.reason);
  }

  await stop(daemon);
  console.log("\n5. the hook outlasts any unattended gate");
  {
    // A short timeout: the lifetime must not shrink with it.
    daemon = await start(true, GATE_MS);
    const id = await spawn({ autonomous: true });
    const hook = (settingsOf(id).hooks.PermissionRequest ?? [])[0]?.hooks[0];
    const maxTime = Number(/ -m (\d+) /.exec(hook?.command ?? "")?.[1] ?? 0);
    check("curl waits a day, and the CLI longer than curl", maxTime >= 24 * 60 * 60 && (hook?.timeout ?? 0) > maxTime, `-m ${maxTime}`);
    await kill(id);
    await stop(daemon);
  }
}

// --- tier two: a real CLI ---------------------------------------------------

const PROMPT = `Call the ${TOOL} tool once with note hello. Then reply with the word done.`;
const real = (body: Record<string, unknown> = {}, flags: string[] = []) => {
  fs.rmSync(MARKER, { force: true });
  return spawn({
    cwd: REAL_CWD,
    // Spelled out because the host's own default may be a hands-off mode, which
    // would never prompt and would prove nothing.
    args: ["--permission-mode", "manual", "--model", "haiku", "--strict-mcp-config", "--mcp-config", `${VERIFY}/mcp.json`, ...flags],
    ...body,
  });
};
const ran = (): boolean => fs.existsSync(MARKER);
const runs = (ms = 30_000) => until(async () => ran(), ms);
const asked = (output: string): boolean => /Do\s*you\s*want/.test(output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ""));

async function realTier(): Promise<void> {
  const daemon = await start(false, REAL_GATE_MS);

  console.log("\n6. real CLI, unattended, approved from Drydock");
  {
    const id = await real({ autonomous: true, input: PROMPT });
    const window = attach(id);
    await window.ready;
    check("the prompt raises a gate", (await opens(id, 40_000)) === true && !ran());
    await window.answer(id, "allow");
    check("approving runs the tool", (await runs()) === true);
    const list = await rows(id);
    check("one row for the call", list.length === 1 && list[0].state === "approved", JSON.stringify(list));
    window.close();
    await kill(id);
  }

  console.log("\n7. real CLI, unattended, nobody answers");
  {
    const id = await real({ autonomous: true, input: PROMPT });
    const failed = await until(async () => (await info(id))?.failure, 60_000);
    check("the run times out and fails", failed?.reason.includes(TOOL) === true, failed?.reason ?? "no failure");
    check("the tool never ran", !ran());
    check("and it hands off", (await until(async () => (await info(id))?.handoff, 10_000)) !== undefined);
    await kill(id);
  }

  console.log("\n8. real CLI, unattended, already allowed");
  {
    const id = await real({ autonomous: true, input: PROMPT }, ["--allowedTools", TOOL]);
    const window = attach(id);
    await window.ready;
    check("it runs", (await runs(40_000)) === true);
    await sleep(2_000);
    const list = await rows(id);
    check(
      "with no gate and no prompt",
      window.seen.requestId === "" && !asked(window.seen.output) && (await gates(id)) === 0,
    );
    check("and is listed as ungated", list.length === 1 && list[0].state === "ungated", JSON.stringify(list));
    window.close();
    await kill(id);
  }

  for (const [n, name, key, runsAfter] of [
    [9, "yes", "1", true],
    [10, "no", "\x1b", false],
  ] as const) {
    console.log(`\n${n}. real CLI, supervised, answered "${name}" in the terminal`);
    const id = await real();
    const window = attach(id);
    await window.ready;
    await sleep(5_000);
    window.input(PROMPT);
    await sleep(500);
    window.input("\r");
    const raised = await opens(id, 40_000);
    check("the gate is raised", raised === true);
    await sleep(1_500);
    window.input(key);
    check("answering there closes it", raised === true && (await closes(id, 10_000)) === true);
    await sleep(3_000);
    check(runsAfter ? "and the tool ran" : "and the tool did not run", ran() === runsAfter);
    window.close();
    await kill(id);
  }

  console.log("\n11. real CLI, unattended, a web search nobody answers");
  const SEARCH = "Call the WebSearch tool once with the query: drydock. If you have to load it with ToolSearch first, do. Then reply with the word done.";
  {
    const id = await real({ autonomous: true, input: SEARCH });
    check("the prompt raises a gate", (await opens(id, 40_000)) === true);
    const failed = await until(async () => (await info(id))?.failure, 40_000);
    check("the run times out and fails", failed?.reason.includes("WebSearch") === true, failed?.reason ?? "no failure");
    check("and it hands off", (await until(async () => (await info(id))?.handoff, 10_000)) !== undefined);
    await kill(id);
  }

  console.log("\n12. real CLI, unattended, a web search already allowed");
  {
    const id = await real({ autonomous: true, input: SEARCH }, ["--allowedTools", "WebSearch"]);
    const window = attach(id);
    await window.ready;
    const search = async () => (await rows(id)).find((row) => row.tool === "WebSearch");
    check("it is listed as ungated", (await until(search, 40_000))?.state === "ungated");
    await sleep(5_000);
    check("with no gate and no prompt", window.seen.requestId === "" && !asked(window.seen.output) && (await search())?.state === "ungated");
    window.close();
    await kill(id);
  }

  console.log("\n13. real CLI, unattended, a file outside the working directory");
  {
    // Only the file holds the word, so only a Read that ran can put it on screen.
    const word = `kelp${process.pid}`;
    fs.writeFileSync(`${VERIFY}/outside.txt`, `${word}\n`);
    const id = await real({ autonomous: true, input: `Use the Read tool, and no other, on ${VERIFY}/outside.txt and reply with the word in it.` });
    const window = attach(id);
    await window.ready;
    check("the prompt raises a gate", (await opens(id, 40_000)) === true && !window.seen.output.includes(word));
    await window.answer(id, "allow");
    check("approving runs the tool", (await until(async () => window.seen.output.includes(word), 30_000)) === true);
    const list = await rows(id);
    check("one row for the call", list.length === 1 && list[0].tool === "Read" && list[0].state === "approved", JSON.stringify(list));
    window.close();
    await kill(id);
  }

  const PLAN =
    `Do not explore. Your plan is one line: create ${VERIFY}/planned.txt containing hi with the Write tool. ` +
    "Write that plan and call ExitPlanMode at once (load it with ToolSearch if you have to). When it is approved, do it.";
  const planning = (body: Record<string, unknown> = {}) =>
    spawn({ cwd: REAL_CWD, args: ["--permission-mode", "plan", "--model", "haiku", "--strict-mcp-config"], ...body });
  const planGate = (id: string) =>
    until(async () => (await rows(id)).find((row) => row.tool === "ExitPlanMode" && row.state === "waiting"), 60_000);
  /** Approve whatever the plan asks for on the way to its gate, and after it. */
  const approveOthers = async (id: string, window: ReturnType<typeof attach>, stopAt: () => Promise<boolean>) => {
    const end = Date.now() + 60_000;
    while (Date.now() < end && !(await stopAt())) {
      if (window.seen.requestId) {
        await window.answer(id, "allow");
        window.seen.requestId = "";
      }
      await sleep(200);
    }
  };
  const waitingPlan = async (id: string): Promise<boolean> =>
    (await rows(id)).some((row) => row.tool === "ExitPlanMode" && row.state === "waiting");

  console.log("\n14. real CLI, unattended, a plan approved from Drydock");
  {
    const id = await planning({ autonomous: true, input: PLAN });
    const window = attach(id);
    await window.ready;
    await approveOthers(id, window, () => waitingPlan(id));
    check("the plan raises a gate", (await planGate(id)) !== undefined);
    await approveOthers(id, window, async () => fs.existsSync(`${VERIFY}/planned.txt`));
    check("approving it lets the agent carry it out", fs.existsSync(`${VERIFY}/planned.txt`), JSON.stringify(await rows(id)));
    window.close();
    await kill(id);
  }

  console.log("\n15. real CLI, unattended, a plan approved in the terminal");
  {
    const id = await planning({ autonomous: true, input: PLAN });
    const window = attach(id);
    await window.ready;
    await approveOthers(id, window, () => waitingPlan(id));
    const raised = (await planGate(id)) !== undefined;
    await sleep(1_500);
    window.input("1");
    const row = async () => (await rows(id)).find((r) => r.tool === "ExitPlanMode");
    check("its gate closes", raised && (await until(async () => (await row())?.state === "unanswered", 10_000)) === true, JSON.stringify(await row()));
    window.close();
    await kill(id);
  }
  // The CLI writes each plan under ~/.claude/plans, beside other sessions'. Ours
  // are the ones that name this run's directory.
  const plans = path.join(process.env.HOME ?? "", ".claude/plans");
  for (const name of fs.existsSync(plans) ? fs.readdirSync(plans) : []) {
    const file = path.join(plans, name);
    if (fs.statSync(file).isFile() && fs.readFileSync(file, "utf8").includes(VERIFY)) fs.rmSync(file);
  }

  await stop(daemon);
}

// --- main -------------------------------------------------------------------

try {
  await stubTier();
  if (!STUB_ONLY) await realTier();
} finally {
  for (const daemon of daemons) daemon.kill("SIGKILL");
  reap();
  await sleep(500);
  if (failures) console.log(`\n  left for a look: ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
