// Drydock hooks, injected into every spawned `claude` via `--settings <file>`
// (DRY-12). This is how the approval (PreToolUse) and ticket-context
// (SessionStart) hooks reach the agent without each target repo having to add
// them to its own .claude/settings.json — they now work in *any* cwd, including
// repo-less projects that fall back to $HOME.
//
// `$DRYDOCK_DAEMON_URL` / `$DRYDOCK_SESSION_ID` / `$DRYDOCK_SESSION_KEY` stay as
// literal text in the command strings; they're expanded by the shell when the
// hook runs, from the session env the daemon injects (session.ts). We write the
// files once at startup and hand claude the path that matches the kind of
// session.
//
// That third variable is why these files can stay generic on a daemon that now
// refuses anonymous requests (DRY-27): the credential is per session and lives
// in the session's own environment, so ONE settings file still works for every
// session, and no user's token is ever handed to an agent. It is deliberately
// only good for `/hook/*` — an agent cannot use it to answer its own permission
// gate, which is the thing it would most like to do.
import { CONFIG as HOST } from "./config.js";
import { log } from "./log.js";
import { expandHome } from "./repos.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG } from "./config.js";

/**
 * Tools gated on `PreToolUse`: asked about on every call, before the CLI
 * decides whether it would prompt (DRY-49).
 *
 * Everything else that prompts is the `PermissionRequest` hook's business. A
 * tool neither hook matches gets Claude Code's own TUI prompt instead of a
 * Drydock gate, which for an autonomous run means a question drawn inside a PTY
 * that has no window, no rail card, no timeout and no handoff.
 *
 * `Monitor` is listed to be reported under its own name. Unlisted, the CLI runs
 * the `Bash` matcher for it and calls it `Bash`, without its timeout or
 * `persistent`, and then asks about it again as `Monitor` (DRY-123).
 *
 * Read/Glob/Grep/Task are deliberately absent: they rarely prompt, so gating
 * them here would invent an approval the CLI never wanted, on the
 * highest-frequency tools an agent uses.
 */
const GATED_TOOLS = "Bash|Edit|MultiEdit|Write|NotebookEdit|WebFetch|Monitor";

/**
 * Tools worth a caption on the rail that the gate above never sees. The gated
 * ones already record their activity daemon-side in `requestPermission()`, so
 * this covers only what's left — and only autonomous sessions load it (see
 * below), because a supervised session pays a subprocess per tool call for a
 * caption that has nowhere to render.
 */
const REPORTED_TOOLS = "Read|Glob|Grep|Task|Agent|WebSearch";

/** MCP tools, named `mcp__server__tool` (DRY-113). */
const MCP_TOOLS = "^mcp__";

/**
 * Every tool (DRY-113, DRY-119): MCP tools, `WebSearch`, a `Read` outside the
 * working directory, whatever the CLI adds next, and the gated ones too, which
 * the CLI asks about again when an `ask` rule matches (DRY-123).
 *
 * Whether one prompts depends on the user's and project's allow rules, which no
 * list here can know, and PreToolUse fires either way. So the ungated ones are
 * asked about on `PermissionRequest`, which the CLI runs only when it is about
 * to ask.
 *
 * AskUserQuestion is out because a gate can't answer it: the CLI ignores an
 * allow that doesn't say which option was picked (DRY-122).
 */
const PROMPTING_TOOLS = "^(?!AskUserQuestion$)";

/**
 * curl exit codes that mean "the daemon went away", and nothing else.
 *
 *   7  couldn't connect          — daemon down when the hook fired
 *   52 empty reply from server   — died mid-request
 *   55 send failure              — died while we were writing
 *   56 recv failure (reset)      — died while we waited on the answer
 *
 * 28 (operation timed out) is deliberately ABSENT, and that omission is the
 * whole reason this is a hand-rolled loop instead of curl's own `--retry`.
 * curl's retry vocabulary is too coarse: `--retry-connrefused` covers only 7,
 * which is the one case that DOESN'T happen when a daemon is killed mid-gate
 * (the connection is established, so it resets — 56 — and plain --retry ignores
 * that), while `--retry-all-errors` sweeps up 28 as well. Retrying a timeout is
 * actively wrong here: curl only runs out after the daemon should have answered
 * (see SUPERVISED_WAIT_S), so a POST again would raise a second gate for one tool
 * call — a duplicate on the rail that nobody can meaningfully answer.
 */
const RETRY_CODES = "7|52|55|56";
const RETRY_DELAY_S = 2;
/** Gate: ~30s of absence, comfortably inside the hook's own timeout. */
const RETRY_ATTEMPTS = 15;
/**
 * Stop: fewer, because its budget is much tighter. Claude Code kills the hook
 * at `timeout`, and the worst case per attempt is the full `-m` plus the delay
 * (a daemon that ACCEPTS and then hangs, rather than refusing). 4 × (8+2) = 40s
 * fits under 45; the 15 above would be killed mid-retry, which is the one
 * outcome worse than giving up — the agent waits and the hook still loses.
 */
const RETRY_ATTEMPTS_QUIET = 4;

/**
 * Wrap a hook's curl so it rides out a daemon restart (DRY-57).
 *
 * A session now outlives its daemon; a gate held open across one did not. The
 * curl is a live connection to the daemon, so a restart killed it, the hook
 * returned nothing, and Claude Code fell back to its own TUI prompt — drawn
 * inside a PTY with no window, which for an unattended run is the exact wedge
 * DRY-49 exists to prevent.
 *
 * The body is buffered BEFORE the loop because `--data-binary @-` reads stdin,
 * and stdin is a pipe that can only be consumed once — a second attempt would
 * otherwise POST nothing and the daemon would raise a gate for an unknown tool.
 *
 * Retrying is only meaningful because a reattached session keeps its id, and
 * because the daemon reconciles its sessions BEFORE it binds the port: anything
 * that gets a connection at all finds this session already adopted, rather than
 * a 404 that would end the run.
 *
 * NOTE ON EXIT STATUS: every path here ends 0, where the bare curl propagated
 * its own failure. That is deliberate — the CLI reads this hook's STDOUT, and
 * an empty body already means "no decision, use your own prompt", so a non-zero
 * status only adds noise to the agent's transcript. The cost is that a
 * genuinely broken hook is indistinguishable from a declined one; the daemon
 * log is where that distinction lives.
 */
function withRetry(
  curl: string,
  opts: { body?: boolean; quiet?: boolean; attempts?: number } = {},
): string {
  const attempts = opts.attempts ?? (opts.quiet ? RETRY_ATTEMPTS_QUIET : RETRY_ATTEMPTS);
  // The replay of the body has to be INSIDE the command substitution:
  // `printf … | out=$(curl …)` pipes into the assignment, not into curl, and
  // leaves curl reading the hook's already-consumed stdin instead.
  const piped = opts.body ? `printf %s "$body" | ${curl}` : curl;
  const attempt = opts.quiet ? `${piped} >/dev/null 2>&1` : `out=$(${piped})`;
  const success = opts.quiet ? "break" : 'printf %s "$out"; break';
  return (
    (opts.body ? "body=$(cat); " : "") +
    "i=0; while :; do " +
    `${attempt}; rc=$?; ` +
    `[ $rc -eq 0 ] && { ${success}; }; ` +
    `i=$((i+1)); [ $i -ge ${attempts} ] && break; ` +
    `case $rc in ${RETRY_CODES}) sleep ${RETRY_DELAY_S};; *) break;; esac; ` +
    "done"
  );
}

/**
 * How long a gate's hook waits for an answer. It must outlast the daemon's own
 * timeout, or the gate stays on the rail with nobody left to tell (DRY-120): an
 * unattended run's hook used to give up after ten minutes of its hour.
 *
 * A day, not the gate's timeout, because the two clocks differ: the CLI counts
 * from the first POST, while a restarted daemon starts the gate's timer again.
 */
const SUPERVISED_WAIT_S = 590;
const UNATTENDED_WAIT_S = Math.max(
  24 * 60 * 60,
  Math.ceil(CONFIG.autonomous.permissionTimeoutMs / 1000) + 60 * 60,
);

/**
 * A hook that asks the daemon and prints its answer.
 *
 * X-Drydock-Outlasts-Gate is how the daemon tells this hook from the ten-minute
 * one that agents started before DRY-120 still run: when this one goes away the
 * CLI gave up on it, and when that one does it had merely run out.
 */
const gateHook = (matcher: string, route: string, seconds: number) => ({
  matcher,
  hooks: [
    {
      type: "command",
      timeout: seconds + 10,
      command: withRetry(
        `curl -s -m ${seconds} -X POST "$DRYDOCK_DAEMON_URL/hook/${route}" ` +
          '-H "Content-Type: application/json" -H "X-Drydock-Session: $DRYDOCK_SESSION_ID" -H "X-Drydock-Key: $DRYDOCK_SESSION_KEY" ' +
          '-H "X-Drydock-Outlasts-Gate: 1" --data-binary @-',
        { body: true },
      ),
    },
  ],
});

const gate = (seconds: number) => gateHook(GATED_TOOLS, "pretooluse", seconds);

// Report-only (DRY-49): tells the daemon what the agent is doing so the rail
// card can say "reading src/foo.ts" instead of showing a bare clock. It NEVER
// gates — it prints nothing, so the CLI reads no decision from it.
//
// Its matcher and the gate's must stay DISJOINT. Claude Code runs every
// matching hook for an event, and two hooks answering one PreToolUse is a race
// over whose decision wins.
const report = {
  matcher: REPORTED_TOOLS,
  hooks: [
    {
      type: "command",
      timeout: 5,
      command:
        'curl -s -m 3 -X POST "$DRYDOCK_DAEMON_URL/hook/activity" -H "Content-Type: application/json" -H "X-Drydock-Session: $DRYDOCK_SESSION_ID" -H "X-Drydock-Key: $DRYDOCK_SESSION_KEY" --data-binary @- >/dev/null 2>&1 || true',
    },
  ],
};

// ── Every tool that prompts (DRY-113, DRY-119) ──
// Unlike PreToolUse, PermissionRequest runs BESIDE the CLI's own dialog rather
// than before it, and whichever answers first wins. A "No" typed into the
// terminal kills the hook; a "Yes" does not, so PostToolUse is how the daemon
// hears about that one. It is also when an unused approval is dropped (DRY-123).

// `report`'s command, at another route.
const promptDone = {
  matcher: PROMPTING_TOOLS,
  hooks: report.hooks.map((h) => ({ ...h, command: h.command.replace("/hook/activity", "/hook/posttooluse") })),
};

// What `auto` blocked (DRY-129), so its row isn't left looking like one that ran.
const promptDenied = {
  matcher: PROMPTING_TOOLS,
  hooks: report.hooks.map((h) => ({ ...h, command: h.command.replace("/hook/activity", "/hook/permissiondenied") })),
};

// Every call of a batch has its result (DRY-129). A critical-path `rm` that the
// CLI's own two-minute countdown denies runs no hook for that call and leaves
// ours waiting, so this is what closes the gate. No matcher: the event has none.
const batchDone = {
  hooks: report.hooks.map((h) => ({ ...h, command: h.command.replace("/hook/activity", "/hook/posttoolbatch") })),
};

const promptHooks = (gateSeconds: number) => ({
  PermissionDenied: [promptDenied],
  PostToolBatch: [batchDone],
  PermissionRequest: [gateHook(PROMPTING_TOOLS, "permissionrequest", gateSeconds)],
  PostToolUse: [promptDone],
  PostToolUseFailure: [promptDone],
});

// An entry of its own rather than more names on `report`'s matcher: a `.` or
// `*` anywhere turns the whole matcher into an unanchored regex, under which
// `Task` also matches `TaskCreate`.
const mcpReport = { ...report, matcher: MCP_TOOLS };

const common = {
  // When the agent ends its turn, tell the daemon so the pane shows "Your turn"
  // (DRY-18). Fire-and-forget: never block the agent from stopping. No matcher
  // — Stop has no tool to match on.
  Stop: [
    {
      hooks: [
        {
          type: "command",
          // Retries too (DRY-57). For an autonomous run this hook IS the ending
          // in practice — an interactive `claude` doesn't exit when it's done,
          // it hands the turn back — so a restart landing on it costs the run
          // its handoff document. Still fire-and-forget: it never blocks the
          // agent from stopping, and gives up quietly if the daemon stays away.
          timeout: 45,
          // The payload is sent since DRY-110: it names the model, and a
          // supervised session that never gates has no other hook that does.
          command: `${withRetry('curl -s -m 8 -X POST "$DRYDOCK_DAEMON_URL/hook/stop" -H "Content-Type: application/json" -H "X-Drydock-Session: $DRYDOCK_SESSION_ID" -H "X-Drydock-Key: $DRYDOCK_SESSION_KEY" --data-binary @-', { body: true, quiet: true })}; true`,
        },
      ],
    },
  ],
  // On startup, pull this session's ticket body (if any) as additionalContext.
  SessionStart: [
    {
      matcher: "startup",
      hooks: [
        {
          type: "command",
          timeout: 30,
          // POST, not GET, since DRY-56: Claude Code pipes the hook payload on
          // stdin, and that payload carries the CLI's own `session_id` — the id
          // `claude --resume` needs, which the daemon has no other source for.
          // A GET threw it away. The response shape is unchanged, and the
          // daemon still answers GET so a session spawned by an older daemon
          // (whose settings file it already read) keeps getting its context.
          command:
            'curl -s -m 25 -X POST "$DRYDOCK_DAEMON_URL/hook/sessionstart" -H "Content-Type: application/json" -H "X-Drydock-Session: $DRYDOCK_SESSION_ID" -H "X-Drydock-Key: $DRYDOCK_SESSION_KEY" --data-binary @-',
        },
      ],
    },
  ],
};

/**
 * Where the two files live: a directory of this daemon's own (DRY-114).
 *
 * They were in `os.tmpdir()` under names every daemon on the host shares, so the
 * last one to start decided which hooks the others' new agents got. The
 * sessions dir is already per-port, and a restart finds the same paths again.
 *
 * A subdirectory, because every daemon reads each `*.json` in the sessions dir
 * as a session. The file NAMES are unchanged because they are compared:
 * `toolCoverage` (session.ts) knows an unattended run by the basename, including
 * one started from the old location.
 *
 * Nothing here removes the old files: agents started from them are still
 * running, and a daemon that has not upgraded still writes them.
 */
const SETTINGS_DIR = path.resolve(expandHome(HOST.sessionsDir), "hooks");

/**
 * A failed write is logged, never thrown: this runs at import, and an unwritable
 * sessions dir is a fault the daemon stays up to report (DRY-48), with its live
 * agents adopted. No agent starts without hooks meanwhile, because `claude`
 * refuses a `--settings` path that does not exist.
 */
function writeSettings(file: string, content: string): void {
  try {
    fs.mkdirSync(SETTINGS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content);
  } catch (err) {
    log.error("could not write the hook settings file; new claude sessions will not start", {
      file,
      err: String(err),
    });
  }
}

/** Path passed to `claude --settings` for an ordinary supervised session. */
export const CLAUDE_SETTINGS_PATH = path.join(SETTINGS_DIR, "drydock-claude-settings.json");

/**
 * Same, plus the activity reporting hook, for autonomous runs.
 *
 * Two files rather than one because the reporting hook is not free: it spawns a
 * curl and makes a round trip before every Read, Glob and Grep an agent
 * performs, which is the most frequent thing it does. A supervised session
 * renders no rail card, so it would be paying that on every tool call to feed a
 * caption nothing displays. It does pay for one curl AFTER each call (DRY-119),
 * which is how a gate answered in the terminal gets closed.
 */
export const CLAUDE_SETTINGS_PATH_AUTONOMOUS = path.join(
  SETTINGS_DIR,
  "drydock-claude-settings-autonomous.json",
);

/**
 * The CLI got a prompt (DRY-139): the first proof that a run a start token began
 * is under way. Printed, not discarded, because the daemon answers `block` when
 * the CLI is in a mode the run may not have; its ordinary `{}` adds nothing to
 * the conversation. Its own short timeout and as few attempts as Stop's: the
 * CLI holds the prompt until this returns, and a report that is lost is made up
 * by the next tool call or Stop, which carry the mode too.
 */
const promptSubmitted = {
  hooks: [
    {
      type: "command",
      timeout: 20,
      command: withRetry(
        `curl -s -m 8 -X POST "$DRYDOCK_DAEMON_URL/hook/promptsubmit" -H "Content-Type: application/json" -H "X-Drydock-Session: $DRYDOCK_SESSION_ID" -H "X-Drydock-Key: $DRYDOCK_SESSION_KEY" --data-binary @-`,
        { body: true, attempts: RETRY_ATTEMPTS_QUIET },
      ),
    },
  ],
};

/**
 * A turn that died on an API error, which runs this instead of Stop (DRY-140).
 * The CLI ignores whatever it prints.
 */
const stopFailed = {
  hooks: [
    {
      type: "command",
      timeout: 45,
      command: `${withRetry('curl -s -m 8 -X POST "$DRYDOCK_DAEMON_URL/hook/stopfailure" -H "Content-Type: application/json" -H "X-Drydock-Session: $DRYDOCK_SESSION_ID" -H "X-Drydock-Key: $DRYDOCK_SESSION_KEY" --data-binary @-', { body: true, quiet: true })}; true`,
    },
  ],
};

writeSettings(
  CLAUDE_SETTINGS_PATH,
  JSON.stringify({ hooks: { PreToolUse: [gate(SUPERVISED_WAIT_S)], ...promptHooks(SUPERVISED_WAIT_S), ...common } }, null, 2),
);
writeSettings(
  CLAUDE_SETTINGS_PATH_AUTONOMOUS,
  JSON.stringify(
    {
      hooks: {
        PreToolUse: [gate(UNATTENDED_WAIT_S), report, mcpReport],
        // Unattended runs only: nothing asks this of a supervised one.
        UserPromptSubmit: [promptSubmitted],
        StopFailure: [stopFailed],
        ...promptHooks(UNATTENDED_WAIT_S),
        ...common,
      },
    },
    null,
    2,
  ),
);
