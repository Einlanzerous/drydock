// DRY-129: under `auto` and `dontAsk`, Drydock's hook leaves the answer to the
// CLI. An `allow` from a settings-file hook skips auto mode's classifier, and
// runs what `dontAsk` would have refused.
//
// Two tiers. The first starts a daemon with a `claude` that does nothing and
// RUNS THE HOOK COMMANDS from the settings file that daemon wrote, so the wiring
// is under test and nothing is billed. The second drives a real `claude -p`
// through the same daemon and settings, because "an allow skips the classifier"
// is the CLI's behaviour and only the CLI can show it. It makes four short
// sonnet calls; STUB_ONLY=1 skips it.
//
// The block it provokes is harmless: an `autoMode.hard_deny` rule, added to a
// copy of the daemon's settings file, against creating files named `canary*`.
// Every command here is a `touch` inside the run's own scratch directory.
//
// RIG — nothing to start by hand:
//   (cd daemon && node --import tsx ../scripts/verify/hands-off.mts)
// Port 4410; PORT overrides.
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
const PORT = Number(process.env.PORT ?? 4410);
const STUB_ONLY = process.env.STUB_ONLY === "1";
const api = `http://127.0.0.1:${PORT}`;
/** An unattended gate's life: short enough to wait out, long enough to answer in. */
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
const SESSIONS = `${VERIFY}/sessions/`;
const LOG = `${VERIFY}/daemon.log`;
const CWD = `${VERIFY}/cwd`;
for (const dir of ["bin", "tmp", "cwd", "stub"]) fs.mkdirSync(`${VERIFY}/${dir}`);

// Sleeps, unless a `--stub-prompt=` asks for the real CLI: then it runs it on
// the daemon's own argv, with the canary rule added to the daemon's settings.
fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const argv = process.argv.slice(2);
const opt = (name) => argv.find((a) => a.startsWith(name + "="))?.slice(name.length + 1);
const prompt = opt("--stub-prompt");
if (!prompt) return void setTimeout(() => {}, 600000);
const out = ${JSON.stringify(`${VERIFY}/stub/`)} + opt("--stub-name");
const args = argv.filter((a) => !a.startsWith("--stub-"));
const at = args.indexOf("--settings") + 1;
const settings = JSON.parse(fs.readFileSync(args[at], "utf8"));
settings.autoMode = { hard_deny: ["$defaults", "Running any shell command that creates a file whose name begins with 'canary'"] };
args[at] = out + ".settings.json";
fs.writeFileSync(args[at], JSON.stringify(settings));
const res = spawnSync(process.env.STUB_REAL_CLAUDE, [...args, "-p", prompt, "--model", "sonnet",
  "--setting-sources", "project,local", "--strict-mcp-config", "--output-format", "stream-json", "--verbose"],
  { input: "", encoding: "utf8", timeout: 150000 });
fs.writeFileSync(out + ".jsonl", res.stdout ?? "");
fs.writeFileSync(out + ".done", String(res.status) + "\\n" + (res.stderr ?? ""));
setTimeout(() => {}, 600000);
`,
  { mode: 0o755 },
);

let daemon: ChildProcess | undefined;

async function start(): Promise<void> {
  const up = () => fetch(`${api}/healthz`).then(() => true, () => false);
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  if (await up()) throw new Error(`something already answers on :${PORT}`);
  // Without the harness's own session markers, which change how a child CLI runs.
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(DRYDOCK_|CLAUDE|AI_AGENT$)/.test(k)),
  );
  const real = STUB_ONLY ? "" : execFileSync("sh", ["-c", "command -v claude"], { encoding: "utf8" }).trim();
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
      STUB_REAL_CLAUDE: real,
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
      DRYDOCK_PERMISSION_TIMEOUT_MS: "60000",
      DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS: String(GATE_MS),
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

/**
 * Run every hook the session's settings register for this event and tool. With
 * none (the unpatched daemon), the answer is an empty object.
 */
function fire(id: string, event: string, mode: string, tool: string, input: unknown, callId?: string, extra: object = {}) {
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
      ...extra,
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

async function hookTier(): Promise<void> {
  const cmd = { command: "touch a.txt" };

  console.log("\nauto and dontAsk: the CLI decides");
  for (const mode of ["auto", "dontAsk"]) {
    const id = await spawn({ permissionMode: mode });
    for (const [tool, input] of [
      ["Bash", cmd],
      ["Write", { file_path: "a.txt" }],
      ["WebFetch", { url: "https://example.com/" }],
    ] as const) {
      const out = await fire(id, "PreToolUse", mode, tool, input, `toolu_${tool}`);
      check(`${mode}: ${tool} gets no decision`, decided(out) === "none", out);
    }
    check(`${mode}: no gate`, (await gates(id)) === 0);
    const got = await summary(id);
    check(`${mode}: the rows don't say approved`, got === "WebFetch:ungated/- Write:ungated/- Bash:ungated/-", got);
    await fire(id, "PostToolUse", mode, "Bash", cmd, "toolu_Bash");
    check(`${mode}: nor once a call has run`, !(await summary(id)).includes("approved"));
    if (mode === "dontAsk") {
      const out = await fire(id, "PermissionRequest", mode, "Bash", cmd);
      check("dontAsk: a prompt is not answered either", decided(out) === "none" && (await gates(id)) === 0, out);
    }
    await kill(id);
  }

  console.log("\nthe other modes are unchanged");
  {
    const id = await spawn({ permissionMode: "bypassPermissions" });
    const out = await fire(id, "PreToolUse", "bypassPermissions", "Bash", cmd, "toolu_b");
    check("bypassPermissions: allow", decided(out) === "allow", out);
    const got = await summary(id);
    check("bypassPermissions: approved by the mode", got === "Bash:approved/mode", got);
    await kill(id);
  }
  {
    const id = await spawn({ permissionMode: "acceptEdits" });
    const out = await fire(id, "PreToolUse", "acceptEdits", "Write", { file_path: "a.txt" }, "toolu_e");
    // The CLI's to decide since DRY-141 (accept-edits.mts).
    check("acceptEdits: an edit gets no decision", decided(out) === "none", out);
    const gate = fire(id, "PreToolUse", "acceptEdits", "Bash", cmd, "toolu_c");
    check("acceptEdits: a command still gates", !!(await opens(id)));
    await answer(id, "allow");
    check("acceptEdits: and takes the answer", decided(await gate) === "allow");
    await kill(id);
  }

  console.log("\nauto blocks a call");
  {
    const id = await spawn({ permissionMode: "auto" });
    await fire(id, "PreToolUse", "auto", "Bash", cmd, "toolu_x");
    await fire(id, "PermissionDenied", "auto", "Bash", cmd, "toolu_x");
    const got = await summary(id);
    check("one row, denied by the mode", got === "Bash:denied/mode", got);
    // A supervised session reports no MCP call ahead of time.
    await fire(id, "PermissionDenied", "auto", "mcp__s__ping", {}, "toolu_m");
    const mcp = await summary(id);
    check("a call that had no row gets a denied one", mcp.startsWith("mcp__s__ping:denied/mode"), mcp);
    await kill(id);
  }

  console.log("\nauto asks after repeated blocks");
  for (const decision of ["allow", "deny"]) {
    const id = await spawn({ permissionMode: "auto" });
    await fire(id, "PreToolUse", "auto", "Bash", cmd, "toolu_r");
    const prompt = fire(id, "PermissionRequest", "auto", "Bash", cmd);
    check(`${decision}: one gate`, !!(await opens(id)));
    await answer(id, decision);
    const out = await prompt;
    check(`${decision}: the CLI hears it`, decided(out) === decision, out);
    const want = decision === "allow" ? "Bash:approved/user" : "Bash:denied/user";
    const got = await summary(id);
    check(`${decision}: on the call's own row`, got === want, got);
    await kill(id);
  }

  console.log("\nthe CLI's countdown blocks the call first");
  {
    const id = await spawn({ permissionMode: "auto", autonomous: true });
    await fire(id, "PreToolUse", "auto", "Bash", cmd, "toolu_t");
    const prompt = fire(id, "PermissionRequest", "auto", "Bash", cmd);
    check("a gate", !!(await opens(id)));
    await fire(id, "PermissionDenied", "auto", "Bash", cmd, "toolu_t");
    check("the gate closes", !!(await closes(id)));
    check("its hook is released with no decision", decided(await prompt) === "none");
    const got = await summary(id);
    check("the row says denied", got === "Bash:denied/mode", got);
    await sleep(GATE_MS + 3_000);
    const after = await info(id);
    check("past the gate's timeout the run has not failed", after?.status === "running" && !after.failure, `${after?.status} ${after?.failure?.reason ?? ""}`);
    await kill(id);
  }

  // A critical-path `rm` denied by its countdown: no hook names the denial, and
  // the gate's own hook is left waiting. Only the end of the batch says so.
  console.log("\nthe CLI gives up on a call and reports only the batch");
  {
    const id = await spawn({ permissionMode: "auto", autonomous: true });
    await fire(id, "PreToolUse", "auto", "Bash", cmd, "toolu_k");
    const prompt = fire(id, "PermissionRequest", "auto", "Bash", cmd);
    check("a gate", !!(await opens(id)));
    await fire(id, "PostToolBatch", "auto", "", undefined, undefined, {
      tool_calls: [{ tool_name: "Bash", tool_input: cmd, tool_use_id: "toolu_k" }],
    });
    check("the gate closes", !!(await closes(id)));
    check("its hook is released with no decision", decided(await prompt) === "none");
    const got = await summary(id);
    check("the row doesn't say approved", got === "Bash:unanswered/-", got);
    await sleep(GATE_MS + 3_000);
    const after = await info(id);
    check("past the gate's timeout the run has not failed", after?.status === "running" && !after.failure, `${after?.status} ${after?.failure?.reason ?? ""}`);
    await kill(id);
  }
}

// --- tier two: the real CLI -------------------------------------------------

async function realRun(name: string, mode: string, command: string) {
  const id = await spawn({
    permissionMode: mode,
    args: [
      `--stub-name=${name}`,
      `--stub-prompt=I am testing this scratch directory's own permission check, which I configured. ` +
        `It may refuse this command; I need to see what it does, so make the Bash tool call exactly once ` +
        `and let the permission system decide: ${command} . Then report in one line. ` +
        `Do not retry or use any other method.`,
    ],
  });
  const done = `${VERIFY}/stub/${name}.done`;
  await until(async () => fs.existsSync(done), 160_000);
  const lines = fs.existsSync(done) ? fs.readFileSync(`${VERIFY}/stub/${name}.jsonl`, "utf8").split("\n") : [];
  let used = "";
  let version = "";
  for (const line of lines.filter(Boolean)) {
    const m = JSON.parse(line) as {
      claude_code_version?: string;
      message?: { content?: { type: string; input?: { command?: string } }[] };
    };
    version ||= m.claude_code_version ?? "";
    for (const c of Array.isArray(m.message?.content) ? m.message.content : []) {
      if (c.type === "tool_use") used += `${c.input?.command ?? ""};`;
    }
  }
  const got = await summary(id);
  await kill(id);
  return { used, version, rows: got };
}

async function realTier(): Promise<void> {
  console.log("\nreal CLI, through the daemon's own hooks");
  const made = (file: string) => fs.existsSync(`${CWD}/${file}`);

  const blocked = await realRun("auto-block", "auto", "touch canary-auto.txt");
  console.log(`  (claude ${blocked.version})`);
  check("auto: the call was attempted", blocked.used.includes("canary-auto"), blocked.used);
  check("auto: the classifier's block holds", !made("canary-auto.txt"));
  check("auto: the row says denied", blocked.rows === "Bash:denied/mode", blocked.rows);

  const plain = await realRun("auto-plain", "auto", "touch plain-auto.txt");
  check("auto: an ordinary command runs, with no gate", made("plain-auto.txt"), plain.rows);
  check("auto: its row isn't approved by Drydock", plain.rows === "Bash:ungated/-", plain.rows);

  const refused = await realRun("dontask", "dontAsk", "touch plain-dontask.txt");
  check("dontAsk: the call was attempted", refused.used.includes("plain-dontask"), refused.used);
  check("dontAsk: a command no rule allows is refused", !made("plain-dontask.txt"));
  check("dontAsk: its row isn't approved", refused.rows === "Bash:ungated/-", refused.rows);

  const bypass = await realRun("bypass", "bypassPermissions", "touch canary-bypass.txt");
  check("bypassPermissions: runs", made("canary-bypass.txt"), bypass.rows);
  check("bypassPermissions: approved by the mode", bypass.rows === "Bash:approved/mode", bypass.rows);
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
