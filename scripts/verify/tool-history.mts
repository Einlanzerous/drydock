// DRY-110: `GET /api/sessions/:id/tools`, the `tool-call` event, and `model`.
//
// The list is served to anyone who may SEE a session, so the claim with teeth is
// negative: a credential planted in a tool's input must not be in the response,
// on the event stream, or in any file the daemon writes. The rest is that a row
// says what actually happened, once, and still does after a restart.
//
// Unlike most harnesses here this one starts its own daemons, because two of the
// claims are about killing one. It POSTs the hook bodies itself, in the shape
// captured from Claude Code v2.1.357, so no real CLI runs and nothing is billed.
//
// RIG — nothing to start by hand:
//   (cd daemon && node --import tsx ../scripts/verify/tool-history.mts)
// Ports 4420 (and 4421 for multi-user); PORT / MULTI_PORT override.
// Section 9 needs a THROWAWAY database and SKIPS without one:
//   docker run -d --rm --name dry110-pg -e POSTGRES_PASSWORD=dry110 \
//     -p 127.0.0.1:55420:5432 --tmpfs /var/lib/postgresql/data postgres:17-alpine
//   DRY110_DATABASE_URL=postgres://postgres:dry110@127.0.0.1:55420/postgres …
// Section 10 (an older daemon reading the same sessions dir) SKIPS without
// BASE_ROOT, a checkout of the release before this one:
//   mkdir /tmp/d110-base && git archive 43832de daemon | tar -x -C /tmp/d110-base
//   ln -s "$PWD/node_modules" /tmp/d110-base/node_modules
//   ln -s "$PWD/daemon/node_modules" /tmp/d110-base/daemon/node_modules
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=/tmp/d110-base runs the
// whole thing against the unpatched daemon. The README lists the measured count
// and the targeted mutations.
import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Detail, SessionInfo, SessionsResponse, SpawnResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4420);
const MULTI_PORT = Number(process.env.MULTI_PORT ?? 4421);
const DATABASE_URL = process.env.DRY110_DATABASE_URL;
const BASE_ROOT = process.env.BASE_ROOT;
/** Short enough to wait out, long enough that a restart fits inside it. */
const GATE_MS = 4_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let skipped = 0;
let passes = 0;
const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d ? ` — ${d}` : ""}`);
  if (ok) passes++;
  else failures++;
};
const skip = (n: string, why: string): void => {
  console.log(`  SKIP  ${n} — ${why}`);
  skipped++;
};

// Restated rather than imported: this file must run against a daemon without them.
interface Row {
  id: string;
  tool: string;
  target?: string;
  at: number;
  state: string;
  decidedBy?: string;
}
interface Listing {
  status: number;
  cap?: number;
  coverage?: string;
  serverNow?: number;
  calls: Row[];
  raw: string;
}

// --- rig --------------------------------------------------------------------

const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
const SESSIONS = `${VERIFY}/sessions/`;
const LOG = `${VERIFY}/daemon.log`;
for (const dir of ["bin", "tmp", "cwd"]) fs.mkdirSync(`${VERIFY}/${dir}`);
// A `claude` that does nothing: what is under test is what the daemon makes of
// hook bodies, and those are POSTed from here.
fs.writeFileSync(`${VERIFY}/bin/claude`, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });

const daemons = new Set<ChildProcess>();

function env(port: number, sessions: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")),
  );
  return {
    ...clean,
    PATH: `${VERIFY}/bin:${process.env.PATH}`,
    // A daemon from before DRY-114 (DAEMON_ROOT, BASE_ROOT) writes the CLI's
    // settings files into os.tmpdir(), which every daemon on this host shares.
    TMPDIR: `${VERIFY}/tmp`,
    DRYDOCK_PORT: String(port),
    DRYDOCK_HOST: "127.0.0.1",
    DRYDOCK_TRACKER: "fixture",
    DRYDOCK_SESSIONS_DIR: sessions,
    DRYDOCK_STATE_FILE: `${VERIFY}/state-${port}.json`,
    DRYDOCK_LOG_FILE: LOG,
    DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
    DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
    DRYDOCK_PERMISSION_TIMEOUT_MS: String(GATE_MS),
    DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS: String(GATE_MS),
    ...extra,
  };
}

async function start(
  root = ROOT,
  port = PORT,
  sessions = SESSIONS,
  extra: Record<string, string> = {},
): Promise<ChildProcess> {
  // Refuse a port somebody else is on: the checks would run against THEIR daemon.
  const taken = await fetch(`http://127.0.0.1:${port}/healthz`).then(
    () => true,
    () => false,
  );
  if (taken) throw new Error(`something already answers on :${port}`);
  const child = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(root, "daemon"),
    env: env(port, sessions, extra),
    stdio: ["ignore", "ignore", "ignore"],
  });
  daemons.add(child);
  for (let i = 0; i < 150; i++) {
    if (await fetch(`http://127.0.0.1:${port}/healthz`).then(() => true, () => false)) return child;
    if (child.exitCode !== null) break;
    await sleep(200);
  }
  throw new Error(`daemon on :${port} never came up — see ${LOG}`);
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

const api = (port = PORT) => `http://127.0.0.1:${port}`;
const bearer = (token?: string): Record<string, string> =>
  token ? { Authorization: `Bearer ${token}` } : {};

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  return { status: res.status, json: (raw ? JSON.parse(raw) : {}) as Record<string, unknown> };
}

async function spawn(
  body: Record<string, unknown> = {},
  port = PORT,
  token?: string,
): Promise<string> {
  const res = await post(
    `${api(port)}/api/sessions`,
    { command: "claude", cwd: `${VERIFY}/cwd`, ...body },
    bearer(token),
  );
  const id = (res.json as unknown as SpawnResponse).session?.id;
  if (!id) throw new Error(`spawn failed: ${res.status} ${JSON.stringify(res.json)}`);
  return id;
}

async function info(id: string, port = PORT): Promise<SessionInfo & { model?: string }> {
  const json = (await (await fetch(`${api(port)}/api/sessions`)).json()) as SessionsResponse;
  const found = json.sessions.find((s) => s.id === id);
  if (!found) throw new Error(`session ${id} is not listed`);
  return found;
}

const kill = (id: string, port = PORT, token?: string) =>
  post(`${api(port)}/api/sessions/${id}/kill`, {}, bearer(token));

async function tools(id: string, port = PORT, token?: string): Promise<Listing> {
  const res = await fetch(`${api(port)}/api/sessions/${id}/tools`, { headers: bearer(token) });
  const raw = await res.text();
  const json = JSON.parse(raw) as Partial<Listing>;
  return { ...json, status: res.status, calls: json.calls ?? [], raw };
}

/** The session's hook key, from its index entry: only needed with auth on. */
function hookHeaders(id: string): Record<string, string> {
  let key: string | undefined;
  try {
    const meta = JSON.parse(fs.readFileSync(`${SESSIONS}${id}.json`, "utf8")) as {
      env: Record<string, string>;
    };
    key = meta.env.DRYDOCK_SESSION_KEY;
  } catch {
    /* auth off needs none */
  }
  return { "X-Drydock-Session": id, ...(key ? { "X-Drydock-Key": key } : {}) };
}

let seq = 0;
const useId = (): string => `toolu_dry110${String(++seq).padStart(6, "0")}`;

interface Call {
  tool: string;
  input?: unknown;
  id?: string | null;
  mode?: string;
  extra?: Record<string, unknown>;
}
const payload = (c: Call): Record<string, unknown> => ({
  hook_event_name: "PreToolUse",
  permission_mode: c.mode ?? "default",
  tool_name: c.tool,
  tool_input: c.input ?? {},
  ...(c.id === null ? {} : { tool_use_id: c.id ?? useId() }),
  ...c.extra,
});

/** The gating hook: held open until somebody answers. Never rejects. */
function gate(id: string, c: Call, port = PORT): Promise<{ status: number; decision?: string }> {
  return post(`${api(port)}/hook/pretooluse`, payload(c), hookHeaders(id)).then(
    (r) => ({
      status: r.status,
      decision: (r.json.hookSpecificOutput as { permissionDecision?: string } | undefined)
        ?.permissionDecision,
    }),
    () => ({ status: 0 }),
  );
}

/** The report-only hook (autonomous runs). */
const report = (id: string, c: Call, port = PORT) =>
  post(`${api(port)}/hook/activity`, payload(c), hookHeaders(id));

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 3_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn().catch(() => undefined);
    if (got) return got;
    if (Date.now() > end) return undefined;
    await sleep(50);
  }
}

const waitingRow = (id: string, port = PORT, token?: string) =>
  until(async () => (await tools(id, port, token)).calls.find((c) => c.state === "waiting"));

async function answer(id: string, decision: string, always = false, port = PORT): Promise<boolean> {
  // The gate's own requestId comes off the event stream snapshot, as the shell's does.
  const stream = await events(port);
  const snapshot = await until(async () =>
    stream.seen
      .filter((e) => e.type === "gate-snapshot")
      .flatMap((e) => e.gates as { sessionId: string; gate: { requestId: string } }[])
      .find((g) => g.sessionId === id),
  );
  stream.close();
  if (!snapshot) return false;
  const res = await post(`${api(port)}/api/sessions/${id}/permission`, {
    requestId: snapshot.gate.requestId,
    decision,
    always,
  });
  return res.status === 200;
}

async function events(port = PORT, token?: string) {
  const stop = new AbortController();
  const seen: Record<string, unknown>[] = [];
  let url = `${api(port)}/api/events`;
  if (token) {
    const st = await post(`${api(port)}/api/auth/stream-token`, {}, bearer(token));
    url += `?token=${encodeURIComponent(String(st.json.token))}`;
  }
  const res = await fetch(url, { signal: stop.signal });
  void (async () => {
    let buf = "";
    const decoder = new TextDecoder();
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";
        for (const frame of frames) {
          const data = frame.split("\n").find((l) => l.startsWith("data:"));
          if (data) seen.push(JSON.parse(data.slice(5)) as Record<string, unknown>);
        }
      }
    } catch {
      /* closed */
    }
  })();
  return { seen, close: () => stop.abort() };
}

const toolEvents = (seen: Record<string, unknown>[], id: string): Row[] =>
  seen.filter((e) => e.type === "tool-call" && e.sessionId === id).map((e) => e.call as Row);

const diskText = (): string =>
  fs
    .readdirSync(SESSIONS)
    .filter((f) => !f.endsWith(".sock"))
    .map((f) => {
      try {
        return fs.readFileSync(`${SESSIONS}${f}`, "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");

// --- the checks -------------------------------------------------------------

async function main(): Promise<void> {
  let daemon = await start();

  console.log("\n1. coverage says which calls a session reports");
  {
    const supervised = await spawn();
    const autonomous = await spawn({ autonomous: true, acceptGates: true });
    const shell = await spawn({ command: "/bin/sh", args: ["-c", "sleep 600"] });
    const a = await tools(supervised);
    check("route answers 200 with an empty list", a.status === 200 && a.calls.length === 0, a.status);
    check("supervised claude -> gated", a.coverage === "gated", a.coverage);
    check("autonomous claude -> reported", (await tools(autonomous)).coverage === "reported");
    check("a shell -> none", (await tools(shell)).coverage === "none");
    check("an unknown id -> 404", (await tools("00000000-0000-0000-0000-000000000000")).status === 404);
    for (const id of [supervised, autonomous, shell]) await kill(id);
  }

  console.log("\n2. newest first, capped");
  {
    const id = await spawn({ autonomous: true, acceptGates: true });
    const stream = await events();
    for (let i = 0; i < 60; i++) {
      await report(id, { tool: "Read", input: { file_path: `/w/file-${i}.ts` }, id: `toolu_order${i}` });
    }
    const list = await tools(id);
    check("the cap is stated", list.cap === 50, String(list.cap));
    check("the list holds exactly the cap", list.calls.length === 50, list.calls.length);
    check(
      "newest first",
      list.calls[0]?.id === "toolu_order59" && list.calls[49]?.id === "toolu_order10",
      `${list.calls[0]?.id} … ${list.calls.at(-1)?.id}`,
    );
    check(
      "a row carries tool, short target, time and state",
      list.calls[0]?.tool === "Read" &&
        list.calls[0]?.target === "file-59.ts" &&
        list.calls[0]?.state === "ungated" &&
        Math.abs((list.serverNow ?? 0) - (list.calls[0]?.at ?? 0)) < 60_000,
      JSON.stringify(list.calls[0]),
    );
    await until(async () => toolEvents(stream.seen, id).length >= 60);
    check("every addition sent an event", toolEvents(stream.seen, id).length === 60, toolEvents(stream.seen, id).length);
    stream.close();
    await kill(id);
  }

  console.log("\n3. waiting, then approved or denied; one row per call");
  {
    const id = await spawn();
    const stream = await events();
    const first = gate(id, { tool: "Bash", input: { command: "bun test" }, id: "toolu_allow" });
    const row = await waitingRow(id);
    check("a gated call shows as waiting", row?.id === "toolu_allow" && row?.target === "bun test", JSON.stringify(row));
    check("and only once", (await tools(id)).calls.length === 1);
    check("the gate can be answered", await answer(id, "allow"));
    await first;
    let calls = (await tools(id)).calls;
    check(
      "then approved, by the user",
      calls.length === 1 && calls[0].state === "approved" && calls[0].decidedBy === "user",
      JSON.stringify(calls),
    );
    await until(async () => toolEvents(stream.seen, id).length >= 2);
    const states = toolEvents(stream.seen, id).map((c) => `${c.id}:${c.state}`);
    check(
      "the events went waiting then approved",
      states.join() === "toolu_allow:waiting,toolu_allow:approved",
      states.join(),
    );

    const second = gate(id, { tool: "Bash", input: { command: "rm -rf /tmp/x" }, id: "toolu_deny" });
    await waitingRow(id);
    await answer(id, "deny");
    await second;
    calls = (await tools(id)).calls;
    check(
      "a denial shows as denied",
      calls[0]?.state === "denied" && calls[0]?.decidedBy === "user" && calls[0]?.target === "rm -rf …",
      JSON.stringify(calls[0]),
    );

    const third = gate(id, { tool: "Bash", input: { command: "bun test" }, id: "toolu_silent" });
    await waitingRow(id);
    const res = await third;
    const silent = (await tools(id)).calls[0];
    check(
      "a supervised gate nobody answered is unanswered, not approved or denied",
      res.decision === undefined && silent?.id === "toolu_silent" && silent.state === "unanswered" && !silent.decidedBy,
      JSON.stringify(silent),
    );
    stream.close();
    await kill(id);

    const run = await spawn({ autonomous: true, acceptGates: true });
    const held = await gate(run, { tool: "Bash", input: { command: "bun test" }, id: "toolu_auto" });
    const timed = (await tools(run)).calls[0];
    check(
      "an autonomous timeout is denied, by the timeout",
      held.decision === "deny" && timed?.state === "denied" && timed.decidedBy === "timeout",
      JSON.stringify(timed),
    );
    await kill(run);
  }

  console.log("\n4. allowed without asking");
  {
    const id = await spawn();
    const one = gate(id, { tool: "Bash", input: { command: "bun test" } });
    await waitingRow(id);
    await answer(id, "allow", true);
    await one;
    const two = await gate(id, { tool: "Bash", input: { command: "git status" }, id: "toolu_always" });
    let row = (await tools(id)).calls[0];
    check(
      "always-allow -> approved, and it says why",
      two.decision === "allow" && row?.id === "toolu_always" && row.state === "approved" && row.decidedBy === "always-allow",
      JSON.stringify(row),
    );
    check("no second row for it", (await tools(id)).calls.length === 2);
    await gate(id, { tool: "Edit", input: { file_path: "/w/session.ts" }, mode: "acceptEdits", id: "toolu_edit" });
    row = (await tools(id)).calls[0];
    check(
      "acceptEdits edit -> ungated, the CLI's to decide (DRY-141)",
      row?.id === "toolu_edit" && row.state === "ungated" && !row.decidedBy && row.target === "session.ts",
      JSON.stringify(row),
    );
    for (const mode of ["bypassPermissions", "auto", "dontAsk"]) {
      const call = { tool: "Write", input: { file_path: "/w/a.ts" }, mode, id: `toolu_${mode}` };
      await gate(id, call);
      await gate(id, call); // a retried hook
      const rows = (await tools(id)).calls.filter((c) => c.id === call.id);
      // Only a bypass is an approval: the CLI has yet to decide the others (DRY-129).
      const want = mode === "bypassPermissions" ? "approved" : "ungated";
      check(
        `${mode} -> one row, ${want}`,
        rows.length === 1 && rows[0].state === want && rows[0].decidedBy === (want === "approved" ? "mode" : undefined),
        JSON.stringify(rows),
      );
    }
    await kill(id);
  }

  console.log("\n5. planted secrets reach neither the wire nor the disk");
  {
    // Split so this file holds no contiguous credential shape for a scanner.
    const S = {
      env: "hunter2pw",
      header: "sk-" + "ant-PLANTEDhdr0000111122223333",
      flag: "PLANTEDflagpw",
      attached: "PLANTEDattached",
      url: "PLANTEDurlpw",
      query: "PLANTEDquery123",
      path: "T000PLANTED/B000PLANTEDhook",
      gh: "ghp_" + "PLANTEDabcdefghij0123456789",
      uuid: "1f0e9d8c-7b6a-4c5d-9e8f-0a1b2c3d4e5f",
      quoted: "PLANTEDquotedpart",
      grep: "PLANTEDgrepword",
      glob: "PLANTEDglobword",
      search: "PLANTEDsearchword",
      content: "PLANTEDfilecontent",
      echo: "PLANTEDplainword",
      opaque: "q9X2mL7vB4nR8tK1wZ6cPLANTED",
    };
    const calls: Call[] = [
      { tool: "Bash", input: { command: `DB_PASSWORD=${S.env} bun run migrate` } },
      { tool: "Bash", input: { command: `curl -H "Authorization: Bearer ${S.header}" https://x.test` } },
      { tool: "Bash", input: { command: `sshpass -p ${S.flag} ssh host` } },
      { tool: "Bash", input: { command: `mysql -p${S.attached} db` } },
      { tool: "Bash", input: { command: `git clone https://me:${S.url}@git.test/r.git` } },
      { tool: "Bash", input: { command: `X="a ${S.quoted} b" make` } },
      { tool: "Bash", input: { command: `echo ${S.echo}` } },
      { tool: "Bash", input: { command: `${S.gh}` } },
      { tool: "Bash", input: { command: `bun test\nexport K=${S.env}` } },
      { tool: "WebFetch", input: { url: `https://hooks.test/services/${S.path}?sig=${S.query}` } },
      { tool: "WebSearch", input: { query: `what is ${S.search}` } },
      { tool: "Agent", input: { description: `check ${S.gh} works` } },
      { tool: "Read", input: { file_path: `/w/${S.uuid}.txt` } },
      { tool: "Write", input: { file_path: "/w/out.txt", content: S.content } },
      { tool: "Write", input: { file_path: `/w/${S.opaque}.log` } },
      { tool: "Glob", input: { pattern: `**/${S.glob}*` } },
      { tool: "Grep", input: { pattern: S.grep } },
      { tool: "Task", input: { description: `rotate token ${S.flag}`, prompt: S.content } },
      { tool: "mcp__x__y", input: { apiKey: S.gh, note: S.content } },
    ];
    // Both doors: the gate (hands-off, so nothing is held) and the report hook.
    const id = await spawn({ autonomous: true, acceptGates: true });
    const stream = await events();
    for (const c of calls) await gate(id, { ...c, mode: "bypassPermissions" });
    for (const c of calls) await report(id, c);
    // And one that sits waiting, so the gate path is on disk mid-flight too.
    const held = gate(id, { tool: "Bash", input: { command: `TOKEN=${S.env} ./deploy` }, id: "toolu_heldsecret" });
    await waitingRow(id);
    await until(async () => toolEvents(stream.seen, id).length >= calls.length * 2 + 1);
    const list = await tools(id);
    const wire = list.raw + JSON.stringify(toolEvents(stream.seen, id));
    const disk = diskText();
    const leaked = (hay: string) => Object.entries(S).filter(([, v]) => hay.includes(v)).map(([k]) => k);
    check("every call was listed", list.calls.length === calls.length * 2 + 1, list.calls.length);
    check("no planted secret in the response or the events", list.calls.length > 0 && leaked(wire).length === 0, leaked(wire).join());
    check("no planted secret anywhere in the sessions dir", disk.includes("toolu_heldsecret") && leaked(disk).length === 0, leaked(disk).join());
    check(
      "no target is longer than 40 characters",
      list.calls.length > 0 && list.calls.every((c) => (c.target?.length ?? 0) <= 40),
    );
    const extraKeys = list.calls.flatMap((c) =>
      Object.keys(c).filter((k) => !["id", "tool", "target", "at", "state", "decidedBy"].includes(k)),
    );
    check("a row has no field that could carry input", list.calls.length > 0 && extraKeys.length === 0, extraKeys.join());
    const targets = new Set(list.calls.map((c) => c.target));
    check(
      "and still says something useful",
      ["bun run migrate", "curl -H …", "hooks.test", "out.txt"].every((t) => targets.has(t)),
      [...targets].join(" | "),
    );
    const mode = fs.statSync(`${SESSIONS}${id}.tools`, { throwIfNoEntry: false })?.mode;
    check("the sidecar is owner-only", mode !== undefined && (mode & 0o777) === 0o600, mode?.toString(8));
    stream.close();
    await kill(id);
    await held;
  }

  console.log("\n6. the model, where a hook names it");
  {
    const id = await spawn();
    const shell = await spawn({ command: "/bin/sh", args: ["-c", "sleep 600"] });
    check("absent until something names it", !("model" in (await info(id))));
    await post(`${api()}/hook/sessionstart`, { source: "startup" }, hookHeaders(id));
    check("a SessionStart without one leaves it absent", !("model" in (await info(id))));
    await post(`${api()}/hook/sessionstart`, { source: "startup", model: "claude-start-1" }, hookHeaders(id));
    check("SessionStart sets it", (await info(id)).model === "claude-start-1", (await info(id)).model);
    await gate(id, { tool: "Edit", mode: "bypassPermissions", extra: { model: "claude-opus-5-6[1m]" } });
    check("PreToolUse updates it", (await info(id)).model === "claude-opus-5-6[1m]", (await info(id)).model);
    await gate(id, { tool: "Read", mode: "bypassPermissions", extra: { model: "claude-sub-1", agent_id: "a1" } });
    check("a subagent's model does not", (await info(id)).model === "claude-opus-5-6[1m]", (await info(id)).model);
    for (const model of ["x".repeat(200), "has a space", 7]) {
      await post(`${api()}/hook/stop`, { model }, hookHeaders(id));
    }
    check("a junk value is ignored", (await info(id)).model === "claude-opus-5-6[1m]", (await info(id)).model);
    await post(`${api()}/hook/stop`, { model: "claude-sonnet-5-6" }, hookHeaders(id));
    check("Stop updates it", (await info(id)).model === "claude-sonnet-5-6", (await info(id)).model);
    check("a shell has none", !("model" in (await info(shell))));
    // The file this session was started with, wherever the daemon keeps it.
    const { args } = (JSON.parse(fs.readFileSync(`${SESSIONS}${id}.json`, "utf8")) as { exec: { args: string[] } }).exec;
    const settings = fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8");
    const stopCmd = (JSON.parse(settings) as { hooks: { Stop: { hooks: { command: string }[] }[] } }).hooks
      .Stop[0].hooks[0].command;
    check("the Stop hook sends its payload", stopCmd.includes("--data-binary @-") && stopCmd.startsWith("body=$(cat)"));
    await kill(id);
    await kill(shell);
  }

  console.log("\n7. a daemon restart keeps the list and strands no gate");
  {
    const id = await spawn();
    await gate(id, { tool: "Edit", input: { file_path: "/w/a.ts" }, mode: "bypassPermissions", id: "toolu_before", extra: { model: "claude-kept-1" } });
    const open = gate(id, { tool: "Bash", input: { command: "bun test" }, id: "toolu_across" });
    const openNoId = gate(id, { tool: "Bash", input: { command: "git status" }, id: null });
    await until(async () => (await tools(id)).calls.filter((c) => c.state === "waiting").length === 2);
    const before = (await tools(id)).calls;
    await stop(daemon, "SIGKILL");
    await Promise.all([open, openNoId]);
    daemon = await start();
    const after = (await tools(id)).calls;
    check("the list survives, same rows in the same order", before.length === 3 && after.map((c) => c.id).join() === before.map((c) => c.id).join(), `${before.length} -> ${after.length}`);
    check("times survive", after.length === 3 && after.every((c, i) => c.at === before[i].at));
    check(
      "a gate open across the restart is unanswered, not left waiting",
      after.length === 3 && after.filter((c) => c.state === "unanswered").length === 2,
      after.map((c) => c.state).join(),
    );
    check("the model survives", (await info(id)).model === "claude-kept-1", (await info(id)).model);

    // The hook retries (hooks.ts withRetry): same body, new daemon.
    const retry = gate(id, { tool: "Bash", input: { command: "bun test" }, id: "toolu_across" });
    const row = await waitingRow(id);
    check("its retry puts the SAME row back to waiting", row?.id === "toolu_across" && (await tools(id)).calls.length === 3, `${row?.id} of ${(await tools(id)).calls.length}`);
    await answer(id, "allow");
    await retry;
    check("and it can then be approved", (await tools(id)).calls.find((c) => c.id === "toolu_across")?.state === "approved");
    const retryNoId = gate(id, { tool: "Bash", input: { command: "git status" }, id: null });
    await waitingRow(id);
    check("a retry without a tool_use_id finds its row too", (await tools(id)).calls.length === 3, (await tools(id)).calls.length);
    await answer(id, "deny");
    await retryNoId;

    console.log("\n8. the files go with the session, and a failed write costs nothing");
    check("the sidecar exists while the session runs", fs.existsSync(`${SESSIONS}${id}.tools`));
    // A directory where the temp file goes makes every later write fail.
    fs.mkdirSync(`${SESSIONS}${id}.tools.tmp`);
    const res = await gate(id, { tool: "Edit", mode: "bypassPermissions", id: "toolu_unwritable" });
    check(
      "with the write failing the hook still answers and the list still grows",
      res.decision === "allow" && (await tools(id)).calls[0]?.id === "toolu_unwritable" && (await info(id)).status === "running",
      JSON.stringify(res),
    );
    fs.rmdirSync(`${SESSIONS}${id}.tools.tmp`);
    await kill(id);
    const gone = await until(async () => fs.readdirSync(SESSIONS).every((f) => !f.startsWith(id)));
    check("nothing of the session is left on disk", gone === true, fs.readdirSync(SESSIONS).filter((f) => f.startsWith(id)).join());

    // Killed with a gate open: closed on the stream even though /kill has
    // already dropped the session from the registry.
    const killed = await spawn();
    const stream = await events();
    const held = gate(killed, { tool: "Bash", input: { command: "bun test" }, id: "toolu_killed" });
    await waitingRow(killed);
    await kill(killed);
    await held;
    await until(async () => toolEvents(stream.seen, killed).length >= 2);
    const last = toolEvents(stream.seen, killed).at(-1);
    check("a gate dangling at exit closes as unanswered", last?.state === "unanswered", JSON.stringify(last));
    stream.close();
    check("and writes nothing back", (await until(async () => fs.readdirSync(SESSIONS).every((f) => !f.startsWith(killed)))) === true);
  }
  await stop(daemon);

  console.log("\n9. multi-user: visibility");
  if (!DATABASE_URL) {
    skip("another account's session is a 404", "DRY110_DATABASE_URL is not set");
  } else {
    const password = "dry110-throwaway-pw";
    const multi = await start(ROOT, MULTI_PORT, SESSIONS, {
      DRYDOCK_MULTI_USER: "1",
      DRYDOCK_AUTH_PASSWORD: password,
      DRYDOCK_DATABASE_URL: DATABASE_URL,
    });
    const login = async (name: string): Promise<string> =>
      String((await post(`${api(MULTI_PORT)}/api/auth/login`, { name, password })).json.token);
    const alice = await login("owner"); // the seeded account
    const bobName = `bob${process.pid}`;
    await post(`${api(MULTI_PORT)}/api/users`, { name: bobName, password }, bearer(alice));
    const bob = await login(bobName);
    const bobStream = await events(MULTI_PORT, bob);
    const mine = await spawn({}, MULTI_PORT, alice);
    const shared = await spawn({ visibility: "public" }, MULTI_PORT, alice);
    for (const id of [mine, shared]) {
      await gate(id, { tool: "Edit", input: { file_path: "/w/a.ts" }, mode: "bypassPermissions" }, MULTI_PORT);
    }
    const own = await tools(mine, MULTI_PORT, alice);
    check("the owner reads it", own.status === 200 && own.calls.length === 1, own.status);
    const other = await tools(mine, MULTI_PORT, bob);
    check("another account gets 404", other.status === 404 && other.calls.length === 0, other.status);
    check("no token gets 401", (await tools(mine, MULTI_PORT)).status === 401);
    check("a public session is readable", (await tools(shared, MULTI_PORT, bob)).calls.length === 1);
    await until(async () => toolEvents(bobStream.seen, shared).length >= 1);
    check("its events reach a spectator", toolEvents(bobStream.seen, shared).length === 1);
    check("a private session's do not", toolEvents(bobStream.seen, mine).length === 0, toolEvents(bobStream.seen, mine).length);
    bobStream.close();
    await kill(mine, MULTI_PORT, alice);
    await kill(shared, MULTI_PORT, alice);
    await sleep(500);
    await stop(multi);
  }

  console.log("\n10. an older daemon over the same sessions dir");
  if (!BASE_ROOT) {
    skip("the sidecar is not read as a session", "BASE_ROOT is not set");
  } else {
    let current = await start();
    const id = await spawn();
    await gate(id, { tool: "Edit", mode: "bypassPermissions" });
    const sidecar = fs.existsSync(`${SESSIONS}${id}.tools`);
    await stop(current);
    const mark = fs.statSync(LOG).size;
    const old = await start(BASE_ROOT);
    const listed = ((await (await fetch(`${api()}/api/sessions`)).json()) as SessionsResponse).sessions;
    const log = fs.readFileSync(LOG).subarray(mark).toString("utf8");
    check("it adopts the session and only the session", sidecar && listed.length === 1 && listed[0].id === id, `${listed.length} listed`);
    check("and complains about nothing in the dir", sidecar && !/different Drydock build|unreadable session/.test(log));
    await kill(id);
    await sleep(500);
    await stop(old);
  }
}

try {
  await main();
} catch (err) {
  failures++;
  console.log(`  FAIL  the run stopped early — ${String(err)}`);
} finally {
  for (const child of [...daemons]) await stop(child, "SIGKILL");
  reap();
  fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed, ${skipped} skipped`);
process.exit(failures ? 1 : 0);
