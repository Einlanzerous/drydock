// DRY-115: a subagent launch is captioned with its description, under the
// tool's new name (`Agent`) and its old one (`Task`).
//
// Two claims, checked apart. The route: a hook body naming either tool puts the
// description on `SessionInfo.activity`, which is the rail's action line. The
// matcher: the settings an autonomous `claude` is started with name both, so the
// report does not rest on the CLI treating `Task` as an alias of `Agent`.
//
// Hook bodies are POSTed from here; the stand-in `claude` only sleeps, so no
// real CLI runs and nothing is billed.
//
// RIG — nothing to start by hand:
//   (cd daemon && node --import tsx ../scripts/verify/agent-caption.mts)
// Port 4423; PORT overrides.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<checkout of the release
// before this one>. The README lists the measured count.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4423);
const API = `http://127.0.0.1:${PORT}`;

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
for (const dir of ["bin", "tmp", "cwd"]) fs.mkdirSync(`${VERIFY}/${dir}`);
fs.writeFileSync(`${VERIFY}/bin/claude`, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });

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
      PATH: `${VERIFY}/bin:${process.env.PATH}`,
      // The daemon writes the CLI's settings files into os.tmpdir(), which every
      // daemon on this host shares. A throwaway must not rewrite prod's.
      TMPDIR: `${VERIFY}/tmp`,
      DRYDOCK_PORT: String(PORT),
      DRYDOCK_HOST: "127.0.0.1",
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: SESSIONS,
      DRYDOCK_STATE_FILE: `${VERIFY}/state.json`,
      DRYDOCK_LOG_FILE: `${VERIFY}/daemon.log`,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 150; i++) {
    if (await up()) return;
    if (daemon.exitCode !== null) break;
    await sleep(200);
  }
  throw new Error(`daemon on :${PORT} never came up`);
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

async function activity(id: string): Promise<string | undefined> {
  const list = (await (await fetch(`${API}/api/sessions`)).json()) as SessionsResponse;
  return list.sessions.find((s) => s.id === id)?.activity;
}

async function hook(id: string, tool: string, input: unknown): Promise<void> {
  const meta = JSON.parse(fs.readFileSync(`${SESSIONS}${id}.json`, "utf8")) as {
    env: Record<string, string>;
  };
  await fetch(`${API}/hook/activity`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Drydock-Session": id,
      "X-Drydock-Key": meta.env.DRYDOCK_SESSION_KEY ?? "",
    },
    body: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input }),
  });
}

try {
  await start();
  const res = await fetch(`${API}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "claude", cwd: `${VERIFY}/cwd`, autonomous: true, acceptGates: true }),
  });
  const id = ((await res.json()) as SpawnResponse).session.id;

  console.log("1. the caption");
  for (const tool of ["Agent", "Task"]) {
    const description = `look for the ${tool} leak`;
    await hook(id, tool, { description, prompt: "PROMPT-TEXT", subagent_type: "general-purpose" });
    const line = await activity(id);
    check(`${tool}: the description`, line === description, String(line));
    await hook(id, tool, { prompt: "PROMPT-TEXT" });
    const bare = await activity(id);
    check(`${tool}: a stand-in caption without one`, bare === "running a subagent", String(bare));
  }

  console.log("2. the autonomous report matcher");
  const settings = JSON.parse(
    fs.readFileSync(`${SESSIONS}hooks/drydock-claude-settings-autonomous.json`, "utf8"),
  ) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
  const report = settings.hooks.PreToolUse.find((h) => h.hooks[0].command.includes("/hook/activity"));
  const names = report?.matcher.split("|") ?? [];
  for (const tool of ["Agent", "Task"]) check(`names ${tool}`, names.includes(tool), report?.matcher ?? "none");

  await fetch(`${API}/api/sessions/${id}/kill`, { method: "POST" });
} finally {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const gone = new Promise((r) => daemon!.once("exit", r));
    daemon.kill();
    await gone;
  }
  reap();
  fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
