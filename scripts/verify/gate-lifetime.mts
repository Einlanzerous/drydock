// DRY-120: an unattended run's gate can be answered for as long as it is shown.
//
// Runs the hook commands out of the daemon's own settings file, as the CLI
// would, with EVERY limit divided by SCALE: the hook's, curl's, and the daemon's
// two gate timeouts. So "ten minutes" here is two seconds, and the proportions,
// which are what was wrong, are the real ones. What the hook PRINTS is what the
// agent hears; the answer route saying 200 is not evidence of anything.
//
// RIG — nothing to start by hand:
//   (cd daemon && node --import tsx ../scripts/verify/gate-lifetime.mts)
// Ports 4530 and 4531; PORT / LONG_PORT override.
//
// LONG=1 adds the one part that can't be scaled: a real `claude` (haiku, one
// short turn) whose gate is approved after eleven real minutes. LONG=only is
// that alone. REAL_CWD (default: this checkout) must be a directory it trusts.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<an unpatched checkout>;
// the README has the counts.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4530);
const LONG_PORT = Number(process.env.LONG_PORT ?? 4531);
const REAL_CWD = process.env.REAL_CWD ?? path.resolve(HERE, "../..");
const SCALE = 300;
/** The shipped defaults, in seconds. */
const SUPERVISED_S = 300;
const UNATTENDED_S = 3600;
/** Past the ten minutes the old hook gave it, well inside the hour. */
const LATE_S = 1000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const scaled = (seconds: number): Promise<void> => sleep((seconds * 1000) / SCALE);
let failures = 0;
let passes = 0;
const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d ? ` — ${d}` : ""}`);
  if (ok) passes++;
  else failures++;
};

// --- rig --------------------------------------------------------------------

const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
for (const dir of ["bin", "tmp", "cwd"]) fs.mkdirSync(`${VERIFY}/${dir}`);
fs.writeFileSync(`${VERIFY}/bin/claude`, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });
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

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 4_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn().catch(() => undefined);
    if (got) return got;
    if (Date.now() > end) return undefined;
    await sleep(50);
  }
}

interface Hook {
  timeout: number;
  command: string;
}

class Daemon {
  readonly api: string;
  readonly sessions: string;
  constructor(readonly port: number) {
    this.api = `http://127.0.0.1:${port}`;
    this.sessions = `${VERIFY}/sessions-${port}/`;
  }

  async start(stubCli: boolean, timeouts: Record<string, string>): Promise<void> {
    const up = () => fetch(`${this.api}/healthz`).then(() => true, () => false);
    // Refuse a port somebody else is on: the checks would run against THEIR daemon.
    if (await up()) throw new Error(`something already answers on :${this.port}`);
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")));
    const child = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
      cwd: path.join(ROOT, "daemon"),
      env: {
        ...clean,
        ...(stubCli ? { PATH: `${VERIFY}/bin:${process.env.PATH}` } : {}),
        TMPDIR: `${VERIFY}/tmp`,
        DRYDOCK_PORT: String(this.port),
        DRYDOCK_HOST: "127.0.0.1",
        DRYDOCK_TRACKER: "fixture",
        DRYDOCK_SESSIONS_DIR: this.sessions,
        DRYDOCK_STATE_FILE: `${VERIFY}/state-${this.port}.json`,
        DRYDOCK_LOG_FILE: `${VERIFY}/daemon-${this.port}.log`,
        DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
        DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
        ...timeouts,
      },
      stdio: ["ignore", "ignore", "ignore"],
    });
    daemons.add(child);
    for (let i = 0; i < 150; i++) {
      if (await up()) return;
      if (child.exitCode !== null) break;
      await sleep(200);
    }
    throw new Error(`daemon on :${this.port} never came up — see ${VERIFY}`);
  }

  async post(url: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${this.api}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async spawn(body: Record<string, unknown> = {}): Promise<string> {
    const res = await this.post("/api/sessions", { command: "claude", cwd: `${VERIFY}/cwd`, ...body });
    const id = (res.json as unknown as SpawnResponse).session?.id;
    if (!id) throw new Error(`spawn failed: ${JSON.stringify(res)}`);
    return id;
  }

  async info(id: string): Promise<SessionInfo | undefined> {
    const json = (await (await fetch(`${this.api}/api/sessions`)).json()) as SessionsResponse;
    return json.sessions.find((s) => s.id === id);
  }

  /** The id of the gate open on a session, off the events stream's snapshot. */
  async gate(id: string): Promise<string | undefined> {
    const abort = new AbortController();
    const res = await fetch(`${this.api}/api/events`, { signal: abort.signal });
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("\n\n")) text += new TextDecoder().decode((await reader.read()).value);
    abort.abort();
    const { gates } = JSON.parse(text.slice(text.indexOf("{"), text.indexOf("\n\n"))) as {
      gates: { sessionId: string; gate: { requestId: string } }[];
    };
    return gates.find((g) => g.sessionId === id)?.gate.requestId;
  }

  async answer(id: string, requestId: string | undefined, decision = "allow"): Promise<number> {
    return (await this.post(`/api/sessions/${id}/permission`, { requestId, decision })).status;
  }

  async lastRow(id: string): Promise<string> {
    const json = (await (await fetch(`${this.api}/api/sessions/${id}/tools`)).json()) as {
      calls: { state: string; decidedBy?: string }[];
    };
    return [json.calls[0]?.state, json.calls[0]?.decidedBy].filter(Boolean).join(" by ");
  }

  kill(id: string) {
    return this.post(`/api/sessions/${id}/kill`, {});
  }

  /** The hook this session's CLI runs before a Bash call. */
  hook(id: string): Hook {
    const { args } = this.meta(id).exec;
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8")) as {
      hooks: { PreToolUse: { matcher: string; hooks: Hook[] }[] };
    };
    const entry = settings.hooks.PreToolUse.find((e) => e.matcher.split("|").includes("Bash"));
    if (!entry) throw new Error("rig not usable: nothing gates Bash");
    return entry.hooks[0];
  }

  meta(id: string): { env: Record<string, string>; exec: { args: string[] } } {
    return JSON.parse(fs.readFileSync(`${this.sessions}${id}.json`, "utf8"));
  }

  /** Run it as the CLI would, everything SCALE times faster. */
  async call(id: string, hook = this.hook(id)) {
    const command = hook.command.replace(/ -m (\d+) /, (_, s: string) => ` -m ${Number(s) / SCALE} `);
    const child = spawnChild("/bin/sh", ["-c", command], {
      env: { PATH: process.env.PATH, ...this.meta(id).env, DRYDOCK_DAEMON_URL: this.api, DRYDOCK_SESSION_ID: id },
      // Its own group, so killing it takes the curl too, as the CLI's abort does.
      detached: true,
    });
    let out = "";
    let ended = false;
    child.stdout.on("data", (d) => (out += d));
    const kill = (): void => {
      if (!ended && child.pid) process.kill(-child.pid, "SIGKILL");
    };
    const limit = setTimeout(kill, (hook.timeout * 1000) / SCALE);
    const done = new Promise<string>((resolve) =>
      child.on("close", () => {
        ended = true;
        clearTimeout(limit);
        resolve(out);
      }),
    );
    child.stdin.end(
      JSON.stringify({ hook_event_name: "PreToolUse", permission_mode: "default", tool_name: "Bash", tool_input: { command: "echo hi" } }),
    );
    const requestId = await until(() => this.gate(id));
    if (!requestId) throw new Error("rig not usable: no gate opened");
    return { requestId, done, kill, ended: () => ended };
  }
}

const heard = (out: string): { permissionDecision?: string; permissionDecisionReason?: string } =>
  out ? ((JSON.parse(out) as { hookSpecificOutput?: object }).hookSpecificOutput ?? {}) : {};

/**
 * The hooks an agent started before DRY-120 goes on using: its settings were read
 * once, when it started. Spelled out because the daemon no longer writes them.
 */
const oldHook = (route: string, seconds: number): Hook => ({
  timeout: seconds + 10,
  command:
    `body=$(cat); out=$(printf %s "$body" | curl -s -m ${seconds} -X POST "$DRYDOCK_DAEMON_URL/hook/${route}" ` +
    '-H "Content-Type: application/json" -H "X-Drydock-Session: $DRYDOCK_SESSION_ID" ' +
    '-H "X-Drydock-Key: $DRYDOCK_SESSION_KEY" --data-binary @-); [ $? -eq 0 ] && printf %s "$out"',
});
const OLD_HOOK = oldHook("pretooluse", 590);
/** DRY-113's, for MCP calls: no header either, but it already waited a day. */
const OLD_MCP_HOOK = oldHook("permissionrequest", 24 * 60 * 60);

// --- the checks -------------------------------------------------------------

async function scaledPart(): Promise<void> {
  const d = new Daemon(PORT);
  await d.start(true, {
    DRYDOCK_PERMISSION_TIMEOUT_MS: String((SUPERVISED_S * 1000) / SCALE),
    DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS: String((UNATTENDED_S * 1000) / SCALE),
  });
  const failed = async (id: string) => (await d.info(id))?.failure?.reason;
  const pastDeadline = () => scaled(UNATTENDED_S + 300);

  console.log("\n1. an unattended run, answered late");
  for (const decision of ["allow", "deny"]) {
    const id = await d.spawn({ autonomous: true, acceptGates: true });
    const call = await d.call(id);
    await scaled(LATE_S);
    const status = await d.answer(id, call.requestId, decision);
    const got = await Promise.race([call.done, sleep(1_000).then(() => "")]);
    check(`${decision}, after ${LATE_S}s: the agent hears it`, status === 200 && heard(got).permissionDecision === decision, `${status}, hook printed ${got || "nothing"}`);
    await d.kill(id);
  }

  console.log("\n2. nobody answers");
  {
    const id = await d.spawn({ autonomous: true, acceptGates: true });
    const call = await d.call(id);
    const got = heard(await call.done);
    check("the agent hears the timeout's deny", got.permissionDecision === "deny" && /nobody to answer/.test(got.permissionDecisionReason ?? ""), JSON.stringify(got));
    // Long enough for the deadline itself, in case the hook ended before it.
    const why = await until(() => failed(id), ((UNATTENDED_S + 300) * 1000) / SCALE);
    check("and the run fails and hands off", /Bash gate/.test(why ?? "") && Boolean(await until(async () => (await d.info(id))?.handoff)));
  }

  console.log("\n3. the CLI gives up on the hook");
  for (const autonomous of [true, false]) {
    const who = autonomous ? "unattended" : "supervised";
    const id = await d.spawn({ autonomous, acceptGates: autonomous });
    const call = await d.call(id);
    call.kill();
    const closed = await until(async () => !(await d.gate(id)), 700);
    check(`${who}: the gate closes`, closed === true);
    check("and answering it is a 409", (await d.answer(id, call.requestId)) === 409);
    check("the row says nobody answered", (await d.lastRow(id)) === "unanswered", await d.lastRow(id));
    if (autonomous) {
      await pastDeadline();
      check("somebody was there, so the run is not failed", (await d.info(id))?.status === "running" && !(await failed(id)), (await failed(id)) ?? "");
    }
    await d.kill(id);
  }

  console.log("\n4. an agent started before this, whose hook runs out after ten minutes");
  {
    const id = await d.spawn({ autonomous: true, acceptGates: true });
    const call = await d.call(id, OLD_HOOK);
    await call.done;
    check("its gate closes then", (await until(async () => !(await d.gate(id)), 700)) === true);
    check("the run is not ended early", (await d.info(id))?.status === "running" && !(await failed(id)));
    await pastDeadline();
    check("at the hour it fails, as it did before", /Bash gate/.test((await failed(id)) ?? ""), (await failed(id)) ?? "no failure");
    check("and hands off", Boolean(await until(async () => (await d.info(id))?.handoff)));
  }
  {
    const taken = await d.spawn({ autonomous: true, acceptGates: true });
    const killed = await d.spawn({ autonomous: true, acceptGates: true });
    for (const id of [taken, killed]) {
      const call = await d.call(id, OLD_HOOK);
      await call.done;
      if (id !== taken) continue;
      await until(async () => !(await d.gate(id)), 700);
      check("a late answer is a 409, not a 200 nobody hears", (await d.answer(id, call.requestId)) === 409);
    }
    await d.post(`/api/sessions/${taken}/autonomy`, { autonomous: false });
    await d.kill(killed);
    await pastDeadline();
    check("one taken over meanwhile is left alone", (await d.info(taken))?.status === "running" && !(await failed(taken)));
    const log = fs.readFileSync(`${VERIFY}/daemon-${PORT}.log`, "utf8");
    check("and a killed one is not failed afterwards", !log.split("\n").some((l) => l.includes("went unanswered") && l.includes(killed)));
    await d.kill(taken);
  }

  {
    const id = await d.spawn({ autonomous: true, acceptGates: true });
    const call = await d.call(id, OLD_MCP_HOOK);
    call.kill();
    const closed = await until(async () => !(await d.gate(id)), 700);
    await pastDeadline();
    check(
      "its MCP hook never runs out, so rejecting that call doesn't fail the run",
      closed === true && (await d.info(id))?.status === "running" && !(await failed(id)),
      (await failed(id)) ?? "",
    );
    await d.kill(id);
  }

  console.log("\n5. a supervised session");
  {
    const id = await d.spawn();
    const call = await d.call(id);
    const got = await call.done;
    check("the daemon still gives up first, and says nothing", got === "{}" && !(await d.gate(id)), got);
    const hook = d.hook(id);
    check("its hook still lives ten minutes", hook.timeout === 600 && hook.command.includes(" -m 590 "), hook.timeout);
    await d.kill(id);
  }
}

async function longPart(): Promise<void> {
  console.log("\n6. a real CLI, approved after eleven minutes");
  const d = new Daemon(LONG_PORT);
  await d.start(false, {});
  const marker = `${VERIFY}/ran`;
  const id = await d.spawn({
    cwd: REAL_CWD,
    autonomous: true, acceptGates: true,
    // Spelled out, because the host's own default may be a mode that never asks.
    args: ["--permission-mode", "manual", "--model", "haiku"],
    input: `Run this exact command with the Bash tool, once: touch ${marker}\nThen reply with the word done.`,
  });
  const requestId = await until(() => d.gate(id), 60_000);
  check("it raises a gate", Boolean(requestId));
  await sleep(11 * 60 * 1000);
  check("which is still open", (await d.gate(id)) === requestId);
  check("the approval is accepted", (await d.answer(id, requestId)) === 200);
  check("and the command runs", (await until(async () => fs.existsSync(marker), 20_000)) === true);
  check("once, on one row", (await d.lastRow(id)) === "approved by user", await d.lastRow(id));
  await d.kill(id);
}

try {
  if (process.env.LONG !== "only") await scaledPart();
  if (process.env.LONG) await longPart();
} catch (err) {
  failures++;
  console.log(`  FAIL  the run stopped early — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  for (const daemon of daemons) daemon.kill("SIGKILL");
  reap();
  await sleep(300);
  if (failures) console.log(`\n  left for a look: ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
