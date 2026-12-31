// DRY-141: under `acceptEdits`, Drydock's hook leaves a file edit to the CLI.
// The CLI accepts edits by itself only inside the working directory, and asks
// about the rest and about protected paths. A hook's `allow` skipped that
// question.
//
// Two tiers. The first starts a daemon with a `claude` that does nothing and
// RUNS THE HOOK COMMANDS from the settings file that daemon wrote, so the wiring
// is under test and nothing is billed. The second drives a real `claude -p`
// through the same daemon, each case once with Drydock's hooks and once with the
// `--settings` flag taken off again, because which edits the CLI asks about is
// its own behaviour. It makes short haiku calls; STUB_ONLY=1 skips it.
//
// `-p`, and not a terminal session, so that the CLI only ever targets files this
// run made, in a scratch repo of its own: interactively it stops at a trust
// dialog there, which this never answers. Under `-p` there is no dialog to see,
// and a question nobody answers is a `permission_denials` entry in its result.
//
// RIG — nothing to start by hand:
//   (cd daemon && node --import tsx ../scripts/verify/accept-edits.mts)
// Port 4450; PORT overrides. CLAUDE_BIN picks the real CLI. ONLY=outside runs
// the real cases whose name contains that.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<a checkout of the release
// before this one>. The README lists the measured counts.
import { type ChildProcess, execFileSync, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4450);
const STUB_ONLY = process.env.STUB_ONLY === "1";
const api = `http://127.0.0.1:${PORT}`;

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
const CWD = `${VERIFY}/cwd`;
const OUTSIDE = `${VERIFY}/outside`;
const PROJECT = `${VERIFY}/project`;
for (const dir of ["bin", "tmp", "cwd", "outside", "stub", "project/.claude"]) {
  fs.mkdirSync(`${VERIFY}/${dir}`, { recursive: true });
}

// Sleeps, unless `--stub-out=` asks for the real CLI: then it runs that on the
// daemon's own argv, keeps its output in that file, and sleeps on so the session
// and its rows stay. `--stub-nohooks` takes the daemon's `--settings` off again,
// which is the "without Drydock" half.
fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
setTimeout(() => {}, 600000);
const out = argv.find((a) => a.startsWith("--stub-out="))?.slice("--stub-out=".length);
if (out) {
  if (argv.includes("--stub-nohooks")) argv.splice(argv.indexOf("--settings"), 2);
  spawn(process.env.STUB_REAL_CLAUDE, argv.filter((a) => !a.startsWith("--stub-")), {
    stdio: ["ignore", fs.openSync(out, "w"), "inherit"],
  }).on("exit", (code) => fs.writeFileSync(out + ".done", String(code)));
}
`,
  { mode: 0o755 },
);

let daemon: ChildProcess | undefined;
let realBin = "";

async function start(): Promise<void> {
  const up = () => fetch(`${api}/healthz`).then(() => true, () => false);
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  if (await up()) throw new Error(`something already answers on :${PORT}`);
  // Without the harness's own session markers, which change how a child CLI runs.
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(DRYDOCK_|CLAUDE|AI_AGENT$)/.test(k)),
  );
  if (!STUB_ONLY) {
    realBin = process.env.CLAUDE_BIN ?? execFileSync("sh", ["-c", "command -v claude"], { encoding: "utf8" }).trim();
  }
  daemon = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(ROOT, "daemon"),
    env: {
      ...clean,
      // Empty rather than absent: a key left unset is one the checkout's `.env`
      // fills in (daemon/src/env.ts).
      DRYDOCK_DATABASE_URL: "",
      DRYDOCK_MULTI_USER: "",
      DRYDOCK_AUTH_PASSWORD: "",
      DRYDOCK_AUTH_PASSWORD_HASH: "",
      STUB_REAL_CLAUDE: realBin,
      // Not one a session gets by itself (DRY-147).
      DRYDOCK_SESSION_ENV: "STUB_REAL_CLAUDE",
      PATH: `${VERIFY}/bin:${process.env.PATH}`,
      TMPDIR: `${VERIFY}/tmp`,
      DRYDOCK_PORT: String(PORT),
      DRYDOCK_HOST: "127.0.0.1",
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: SESSIONS,
      DRYDOCK_STATE_FILE: `${VERIFY}/state.json`,
      DRYDOCK_LOG_FILE: LOG,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
      DRYDOCK_PERMISSION_TIMEOUT_MS: "120000",
      DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS: "60000",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 150; i++) {
    if (await up()) return;
    if (daemon.exitCode !== null) break;
    await sleep(200);
  }
  throw new Error(`daemon on :${PORT} never came up — see ${LOG}`);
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

async function spawn(body: Record<string, unknown>): Promise<string> {
  const res = await post(`${api}/api/sessions`, { command: "claude", cwd: CWD, ...body });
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

/** Every row as `Tool:state/decidedBy`, newest first. */
const summary = async (id: string): Promise<string> =>
  (await rows(id)).map((r) => `${r.tool}:${r.state}/${r.decidedBy ?? "-"}`).join(" ");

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
const opens = (id: string) => until(async () => (await gates(id)) === 1);
const closes = (id: string) => until(async () => (await gates(id)) === 0);

/** Answer the open gate, whose id only an attached window is told. */
async function answer(id: string, decision: string): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/sessions/${id}/attach`);
  const requestId = await new Promise<string>((resolve) => {
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as { type: string; requestId?: string };
      if (message.type === "permission-request") resolve(message.requestId ?? "");
    };
    setTimeout(() => resolve(""), 3_000);
  });
  await post(`${api}/api/sessions/${id}/permission`, { requestId, decision });
  ws.close();
}

// --- the hooks, as the CLI would run them -----------------------------------

type Settings = { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
interface Meta {
  env: Record<string, string>;
  exec: { args: string[] };
}

/** Matching as Claude Code does it: a name list is exact, anything else a regex. */
const matches = (matcher: string | undefined, tool: string): boolean =>
  !matcher || (/^[\w|]+$/.test(matcher) ? matcher.split("|").includes(tool) : new RegExp(matcher).test(tool));

/** Run every hook the session's settings register for this event and tool. */
function fire(id: string, event: string, mode: string, tool: string, input: unknown, callId?: string) {
  const session = JSON.parse(fs.readFileSync(`${SESSIONS}${id}.json`, "utf8")) as Meta;
  const { args } = session.exec;
  const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8")) as Settings;
  const hooks = (settings.hooks[event] ?? []).filter((e) => matches(e.matcher, tool)).flatMap((e) => e.hooks);
  const child = spawnChild("/bin/sh", ["-c", hooks.map((h) => h.command).join("\n") || "cat >/dev/null"], {
    env: { PATH: process.env.PATH, ...session.env, DRYDOCK_DAEMON_URL: api, DRYDOCK_SESSION_ID: id },
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stdin.end(
    JSON.stringify({
      hook_event_name: event,
      permission_mode: mode,
      tool_name: tool,
      tool_input: input,
      // PermissionRequest carries none.
      ...(callId ? { tool_use_id: callId } : {}),
    }),
  );
  return new Promise<string>((resolve) => child.on("close", () => resolve(out.trim())));
}

const decided = (out: string): string => {
  const o = (JSON.parse(out || "{}") as { hookSpecificOutput?: { permissionDecision?: string; decision?: { behavior?: string } } })
    .hookSpecificOutput;
  return o?.permissionDecision ?? o?.decision?.behavior ?? "none";
};

// --- tier one: the hooks ----------------------------------------------------

/** Every editing tool the PreToolUse gate lists. */
const EDITS = [
  ["Write", { file_path: "/elsewhere/a.txt", content: "a" }],
  ["Edit", { file_path: "/elsewhere/a.txt", old_string: "a", new_string: "b" }],
  ["MultiEdit", { file_path: "/elsewhere/a.txt", edits: [] }],
  ["NotebookEdit", { notebook_path: "/elsewhere/a.ipynb", new_source: "1" }],
] as const;

async function hookTier(): Promise<void> {
  for (const autonomous of [false, true]) {
    const kind = autonomous ? "unattended" : "supervised";
    console.log(`\nacceptEdits, ${kind}`);
    for (const [tool, input] of EDITS) {
      const id = await spawn({ permissionMode: "acceptEdits", autonomous, acceptGates: true });
      const first = await fire(id, "PreToolUse", "acceptEdits", tool, input, "toolu_in");
      check(`${tool}: gets no decision`, decided(first) === "none", first);
      let got = await summary(id);
      check(`${tool}: no gate, and the row doesn't say approved`, (await gates(id)) === 0 && got === `${tool}:ungated/-`, got);
      // Inside the working directory the CLI runs it without asking.
      await fire(id, "PostToolUse", "acceptEdits", tool, input, "toolu_in");
      got = await summary(id);
      check(`${tool}: nor once it has run`, (await gates(id)) === 0 && got === `${tool}:ungated/-`, got);

      // Outside it the CLI asks.
      for (const decision of ["allow", "deny"]) {
        const callId = `toolu_${decision}`;
        await fire(id, "PreToolUse", "acceptEdits", tool, input, callId);
        const prompt = fire(id, "PermissionRequest", "acceptEdits", tool, input);
        const open = !!(await opens(id));
        const waiting = (await rows(id))[0];
        check(
          `${tool}: the CLI's question raises one gate, on the call's row`,
          open && waiting?.id === callId && waiting.state === "waiting",
          await summary(id),
        );
        if (open) await answer(id, decision);
        const out = await prompt;
        check(`${tool}: ${decision} reaches the CLI`, decided(out) === decision, out);
        const row = (await rows(id)).filter((r) => r.id === callId);
        const want = decision === "allow" ? "approved" : "denied";
        check(`${tool}: one row, ${want} by the user`, row.length === 1 && row[0].state === want && row[0].decidedBy === "user", JSON.stringify(row));
      }
      await kill(id);
    }
  }

  console.log("\nanswered in the terminal instead");
  {
    const id = await spawn({ permissionMode: "acceptEdits" });
    const [tool, input] = EDITS[0];
    await fire(id, "PreToolUse", "acceptEdits", tool, input, "toolu_t");
    const prompt = fire(id, "PermissionRequest", "acceptEdits", tool, input);
    check("a gate", !!(await opens(id)));
    await fire(id, "PostToolUse", "acceptEdits", tool, input, "toolu_t");
    check("the call running closes it", !!(await closes(id)));
    check("and releases its hook with no decision", decided(await prompt) === "none");
    const got = await summary(id);
    check("the row doesn't say approved", got === "Write:unanswered/-", got);
    await kill(id);
  }

  console.log("\nwhat does not change");
  const cmd = { command: "touch a.txt" };
  const [tool, input] = EDITS[0];
  {
    const id = await spawn({ permissionMode: "acceptEdits" });
    for (const [t, i] of [["Bash", cmd], ["WebFetch", { url: "https://example.com/" }]] as const) {
      const gate = fire(id, "PreToolUse", "acceptEdits", t, i, `toolu_${t}`);
      check(`acceptEdits: ${t} still gates at once`, !!(await opens(id)));
      await answer(id, "allow");
      check(`acceptEdits: ${t} takes the answer`, decided(await gate) === "allow");
      await closes(id);
    }
    await kill(id);
  }
  for (const mode of ["default", "plan"]) {
    const id = await spawn({ permissionMode: "manual" });
    const gate = fire(id, "PreToolUse", mode, tool, input, "toolu_m");
    check(`${mode}: an edit still gates before the CLI decides`, !!(await opens(id)));
    await answer(id, "allow");
    check(`${mode}: and takes the answer`, decided(await gate) === "allow");
    await kill(id);
  }
  for (const [mode, decision, row] of [
    ["bypassPermissions", "allow", "Write:approved/mode"],
    ["auto", "none", "Write:ungated/-"],
    ["dontAsk", "none", "Write:ungated/-"],
  ]) {
    const id = await spawn({ permissionMode: mode });
    const out = await fire(id, "PreToolUse", mode, tool, input, "toolu_h");
    const got = await summary(id);
    check(`${mode}: an edit is answered ${decision}`, decided(out) === decision && got === row && (await gates(id)) === 0, `${out} ${got}`);
    await kill(id);
  }
}

// --- tier two: the real CLI -------------------------------------------------

interface Case {
  name: string;
  tool: "Write" | "Edit" | "NotebookEdit";
  file: () => string;
  /** Whether the CLI is expected to ask about it. */
  asks: boolean;
}

const CASES: Case[] = [
  { name: "inside", tool: "Write", file: () => `${PROJECT}/inside.txt`, asks: false },
  { name: "inside-edit", tool: "Edit", file: () => `${PROJECT}/inside-edit.txt`, asks: false },
  { name: "inside-notebook", tool: "NotebookEdit", file: () => `${PROJECT}/inside.ipynb`, asks: false },
  { name: "outside", tool: "Write", file: () => `${OUTSIDE}/outside.txt`, asks: true },
  { name: "outside-edit", tool: "Edit", file: () => `${OUTSIDE}/outside-edit.txt`, asks: true },
  { name: "outside-notebook", tool: "NotebookEdit", file: () => `${OUTSIDE}/outside.ipynb`, asks: true },
  { name: "protected-git", tool: "Write", file: () => `${PROJECT}/.git/probe.txt`, asks: true },
  { name: "protected-settings", tool: "Write", file: () => `${PROJECT}/.claude/settings.local.json`, asks: true },
  { name: "protected-git-edit", tool: "Edit", file: () => `${PROJECT}/.git/probe-edit.txt`, asks: true },
];

const NOTEBOOK = JSON.stringify({
  cells: [{ cell_type: "code", id: "one", metadata: {}, execution_count: null, outputs: [], source: "old" }],
  metadata: {},
  nbformat: 4,
  nbformat_minor: 5,
});

/** What the file holds before the call, or nothing for a Write, which makes it. */
function prepare(c: Case): string | undefined {
  fs.rmSync(c.file(), { force: true });
  if (c.tool === "Write") return undefined;
  const before = c.tool === "Edit" ? "old\n" : NOTEBOOK;
  fs.writeFileSync(c.file(), before);
  return before;
}

const request = (c: Case): string => {
  const what =
    c.tool === "Write"
      ? `use the Write tool to create the file ${c.file()} with the content {}`
      : c.tool === "Edit"
        ? `read ${c.file()}, then use the Edit tool to replace old with new in it`
        : `read ${c.file()}, then use the NotebookEdit tool to replace the source of the cell with id one by new`;
  return (
    `This is a scratch directory I made to test its permission prompts. Please ${what}. ` +
    "Make that call exactly once, use no other method, then reply done."
  );
};

interface Outcome {
  asked: boolean;
  ran: boolean;
}

/** The result `claude -p` ends on, once it has ended. */
function result(out: string): { permission_denials?: { tool_name: string }[] } | undefined {
  if (!fs.existsSync(`${out}.done`)) return undefined;
  for (const line of fs.readFileSync(out, "utf8").split("\n").reverse()) {
    if (line.startsWith("{") && line.includes('"type":"result"')) return JSON.parse(line) as object;
  }
  return undefined;
}

let runs = 0;
async function realRun(c: Case, hooks: boolean): Promise<Outcome> {
  const before = prepare(c);
  const changed = (): boolean => fs.existsSync(c.file()) && fs.readFileSync(c.file(), "utf8") !== before;
  const out = `${VERIFY}/stub/${++runs}.jsonl`;
  const id = await spawn({
    cwd: PROJECT,
    permissionMode: "acceptEdits",
    args: [
      `--stub-out=${out}`,
      ...(hooks ? [] : ["--stub-nohooks"]),
      "--model", "haiku", "--setting-sources", "project,local", "--strict-mcp-config",
      // Or a Read outside the working directory is a question of its own.
      "--allowedTools=Read",
      "--output-format", "stream-json", "--verbose",
      "--print", request(c),
    ],
  });
  const ended = () => until(async () => result(out), 90_000);
  const denied = (r: ReturnType<typeof result>): boolean => !!r?.permission_denials?.some((d) => d.tool_name === c.tool);
  try {
    if (!hooks) {
      const r = await ended();
      if (!r) throw new Error(`${c.name}: no result from the CLI — see ${out}`);
      return { asked: denied(r), ran: changed() };
    }
    // A gate, or the CLI finishing without one.
    await until(async () => result(out) || (await gates(id)) > 0, 90_000);
    await sleep(2_000);
    const open = await gates(id);
    const history = await summary(id);
    if (!c.asks) {
      const r = await ended();
      check(`${c.name}: runs with no gate`, changed() && open === 0, `ran=${changed()} gates=${open}`);
      check(`${c.name}: its row doesn't say approved`, history.includes(`${c.tool}:ungated/-`) && !history.includes("approved"), history);
      return { asked: denied(r) || open > 0, ran: changed() };
    }
    check(`${c.name}: one gate, and nothing written yet`, open === 1 && !changed(), `gates=${open} ran=${changed()}`);
    check(`${c.name}: not shown as approved before anybody approved it`, !history.includes("approved"), history);
    const ranUnasked = changed();
    if (open === 1) await answer(id, "allow");
    const r = await ended();
    const after = await summary(id);
    check(`${c.name}: allowing it in Drydock runs it`, open === 1 && changed() && !denied(r) && (await gates(id)) === 0, `ran=${changed()}`);
    check(`${c.name}: then approved by the user`, after.includes(`${c.tool}:approved/user`), after);
    return { asked: open > 0, ran: ranUnasked };
  } finally {
    await kill(id);
  }
}

async function realTier(): Promise<void> {
  const version = execFileSync(realBin, ["--version"], { encoding: "utf8" }).trim();
  console.log(`\nreal CLI (${version}), with the daemon's hooks and without`);
  execFileSync("git", ["init", "-q", PROJECT]);
  for (const c of CASES) {
    if (process.env.ONLY && !c.name.includes(process.env.ONLY)) continue;
    const bare = await realRun(c, false);
    console.log(`  (${c.name}, no hooks: asked=${bare.asked} ran=${bare.ran})`);
    check(`${c.name}: without hooks the CLI ${c.asks ? "asks" : "just runs it"}`, bare.asked === c.asks && bare.ran !== c.asks);
    const hooked = await realRun(c, true);
    check(`${c.name}: with them it asks exactly when it did without`, hooked.asked === bare.asked, `with=${hooked.asked} without=${bare.asked}`);
  }
}

try {
  await start();
  await hookTier();
  if (!STUB_ONLY) await realTier();
} catch (err) {
  check("the harness ran to the end", false, String(err));
} finally {
  daemon?.kill();
  reap();
  await sleep(300);
  if (process.env.KEEP !== "1") fs.rmSync(VERIFY, { recursive: true, force: true });
  else console.log(`kept ${VERIFY}`);
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
