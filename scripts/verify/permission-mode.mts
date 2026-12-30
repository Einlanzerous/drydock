// DRY-112: every `claude` is started in a NAMED permission mode.
//
// `manual` used to be "pass no flag", which takes whatever the host defaults to.
// Where that default is `auto`, the hook reports `auto`, the daemon raises no
// gate on the strength of it, and a run labelled manual never asks.
//
// The stand-in `claude` below is such a host: it takes its mode from
// `--permission-mode` (last one wins) and is in `auto` without it. It runs the
// PreToolUse hook out of the `--settings` file it was handed, so the daemon's
// real settings, curl and route are all on the path. No real CLI runs and
// nothing is billed. What it cannot show is that the real CLI accepts the
// spelling; the README says how that was checked.
//
// RIG — nothing to start by hand:
//   (cd daemon && node --import tsx ../scripts/verify/permission-mode.mts)
// Port 4422; PORT overrides.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<checkout of the release
// before this one>. The README lists the measured count.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4422);
const API = `http://127.0.0.1:${PORT}`;
const WARNING = "reports a permission mode it was not started with";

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
for (const dir of ["bin", "tmp", "cwd", "stub"]) fs.mkdirSync(`${VERIFY}/${dir}`);

// Calls the tool named by `--stub-tool=` twice, so "warned once" has something
// to be once about. `--stub-report=` is a person changing the mode in the
// terminal: the hook then says that instead.
fs.writeFileSync(
  `${VERIFY}/bin/claude`,
  `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const argv = process.argv.slice(2);
const opt = (name) => argv.filter((a) => a.startsWith(name + "=")).map((a) => a.slice(name.length + 1)).pop();
let mode = "auto";
argv.forEach((a, i) => { if (a === "--permission-mode") mode = argv[i + 1]; });
if (mode === "manual") mode = "default";
mode = opt("--stub-report") ?? mode;
const settings = JSON.parse(fs.readFileSync(argv[argv.indexOf("--settings") + 1], "utf8"));
const out = ${JSON.stringify(`${VERIFY}/stub/`)} + process.env.DRYDOCK_SESSION_ID;
fs.writeFileSync(out + ".argv", JSON.stringify(argv));
const tool = opt("--stub-tool") ?? "Bash";
for (const n of [1, 2]) {
  const hook = settings.hooks.PreToolUse.find((h) => new RegExp("^(" + h.matcher + ")$").test(tool));
  const res = spawnSync("sh", ["-c", hook.hooks[0].command], {
    input: JSON.stringify({ tool_name: tool, tool_input: { command: "echo hi", file_path: "a.txt" }, tool_use_id: "toolu_" + n, permission_mode: mode }),
    encoding: "utf8",
  });
  fs.appendFileSync(out + ".answers", res.stdout + "\\n");
}
setTimeout(() => {}, 600000);
`,
  { mode: 0o755 },
);

let daemon: ChildProcess | undefined;

async function start(): Promise<void> {
  const up = () => fetch(`${API}/healthz`).then(() => true, () => false);
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  if (await up()) throw new Error(`something already answers on :${PORT}`);
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")),
  );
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
      DRYDOCK_AUTONOMOUS_PERMISSION_MODE: "",
      PATH: `${VERIFY}/bin:${process.env.PATH}`,
      // The daemon writes the CLI's settings files into os.tmpdir(), which every
      // daemon on this host shares. A throwaway must not rewrite prod's.
      TMPDIR: `${VERIFY}/tmp`,
      DRYDOCK_PORT: String(PORT),
      DRYDOCK_HOST: "127.0.0.1",
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: SESSIONS,
      DRYDOCK_STATE_FILE: `${VERIFY}/state.json`,
      DRYDOCK_LOG_FILE: LOG,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
      // Long enough that a gate is still open when it is looked for.
      DRYDOCK_PERMISSION_TIMEOUT_MS: "60000",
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

// --- scenarios --------------------------------------------------------------

interface Ran {
  id: string;
  argv: string[];
  state: string;
  decidedBy?: string;
  gates: number;
}

/** Spawn, wait for the first call to be gated or decided, read it, kill. */
async function run(body: Record<string, unknown>, calls = 1): Promise<Ran> {
  const res = await fetch(`${API}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "claude", cwd: `${VERIFY}/cwd`, ...body }),
  });
  const id = ((await res.json()) as SpawnResponse).session.id;
  let rows: { state: string; decidedBy?: string }[] = [];
  for (let i = 0; i < 100 && rows.length < calls; i++) {
    await sleep(100);
    const listing = (await (await fetch(`${API}/api/sessions/${id}/tools`)).json()) as {
      calls: typeof rows;
    };
    rows = listing.calls;
  }
  const list = (await (await fetch(`${API}/api/sessions`)).json()) as SessionsResponse;
  const info: SessionInfo | undefined = list.sessions.find((s) => s.id === id);
  const argvFile = `${VERIFY}/stub/${id}.argv`;
  const argv = fs.existsSync(argvFile) ? (JSON.parse(fs.readFileSync(argvFile, "utf8")) as string[]) : [];
  await fetch(`${API}/api/sessions/${id}/kill`, { method: "POST" });
  const first = rows.at(-1);
  return {
    id,
    argv,
    state: first?.state ?? "none",
    decidedBy: first?.decidedBy,
    gates: info?.pendingPermissions ?? -1,
  };
}

const flags = (argv: string[]): string =>
  argv.flatMap((a, i) => (a === "--permission-mode" ? [argv[i + 1]] : [])).join(",");
const gated = (r: Ran): boolean => r.state === "waiting" && r.gates === 1;
const waved = (r: Ran): boolean => r.state === "approved" && r.decidedBy === "mode" && r.gates === 0;
/** No gate, and no answer either: the CLI decides (DRY-129). */
const left = (r: Ran): boolean => r.state === "ungated" && r.gates === 0;
const seen = (r: Ran): string => `${r.state}/${r.decidedBy ?? "-"}, gates=${r.gates}`;
const warnings = (id: string): string[] =>
  fs.readFileSync(LOG, "utf8").split("\n").filter((l) => l.includes(WARNING) && l.includes(id));

try {
  await start();

  console.log("1. manual on a host whose default is hands-off");
  const quiet: Ran[] = [];
  for (const [label, body] of [
    ["supervised, mode asked for", { permissionMode: "manual" }],
    ["supervised, mode left out", {}],
    ["unattended, mode asked for", { permissionMode: "manual", autonomous: true, acceptGates: true }],
    ["unattended, host default", { autonomous: true, acceptGates: true }],
  ] as const) {
    for (const tool of ["Bash", "Write"]) {
      const r = await run({ ...body, args: [`--stub-tool=${tool}`] });
      quiet.push(r);
      check(`${label}: ${tool} raises a gate`, gated(r), seen(r));
      check(`${label}: ${tool} started as default`, flags(r.argv) === "default", flags(r.argv) || "no flag");
    }
  }

  console.log("2. the other modes");
  for (const mode of ["auto", "bypassPermissions", "dontAsk"]) {
    const r = await run({ permissionMode: mode, autonomous: true, acceptGates: true });
    quiet.push(r);
    const bypass = mode === "bypassPermissions";
    check(`${mode}: ${bypass ? "allowed" : "left to the CLI"} without a gate`, bypass ? waved(r) : left(r), seen(r));
    check(`${mode}: flag sent as is`, flags(r.argv) === mode, flags(r.argv));
  }
  const bash = await run({ permissionMode: "acceptEdits", autonomous: true, acceptGates: true });
  const edit = await run({ permissionMode: "acceptEdits", autonomous: true, acceptGates: true, args: ["--stub-tool=Write"] });
  quiet.push(bash, edit);
  check("acceptEdits: Bash raises a gate", gated(bash), seen(bash));
  check("acceptEdits: Write is left to the CLI without a gate", left(edit), seen(edit));
  check("acceptEdits: flag sent as is", flags(edit.argv) === "acceptEdits", flags(edit.argv));

  console.log("3. a reported mode that is not the one started with");
  const moved = await run({ permissionMode: "manual", args: ["--stub-report=auto"] }, 2);
  check("the hook's mode is still what decides", left(moved), seen(moved));
  const lines = warnings(moved.id);
  check("it is logged, once for two calls", lines.length === 1, `${lines.length} line(s)`);
  check(
    "the line names both modes",
    !!lines[0]?.includes("default") && !!lines[0]?.includes("auto"),
    lines[0]?.slice(0, 200) ?? "no line",
  );
  const noisy = quiet.filter((r) => warnings(r.id).length);
  check("a run in the mode it was started with logs nothing", noisy.length === 0, `${noisy.length} of ${quiet.length}`);

  console.log("4. a caller's own flag still wins");
  const own = await run({ permissionMode: "manual", args: ["--permission-mode", "auto"] });
  check("args come after the daemon's flag", flags(own.argv) === "default,auto", flags(own.argv));
  check("and that run is logged as differing", warnings(own.id).length === 1, `${warnings(own.id).length} line(s)`);
} finally {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const gone = new Promise((r) => daemon!.once("exit", r));
    daemon.kill();
    await gone;
  }
  reap();
  if (failures && process.env.KEEP) console.log(`kept ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
