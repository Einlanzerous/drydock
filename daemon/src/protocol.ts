// Wire protocol shared between daemon and shell.
// (Duplicated verbatim in shell/src/lib/protocol.ts — keep them in sync.)

export type PermissionDecision = "allow" | "deny";

/**
 * One gate still waiting on an answer. The same shape wherever a gate is
 * surfaced — the per-pane replay and the shell-wide event stream (DRY-50) —
 * so a gate can never render on one surface and be missing from the other.
 */
export interface PendingGate {
  requestId: string;
  tool: string;
  input: unknown;
  /**
   * Epoch ms the gate was raised. Load-bearing rather than decorative: the
   * shell-wide stream outlives any pane, so a client can learn about a gate
   * long after the fact and cannot infer the age itself. "How long has this
   * been held" is how a wedge becomes legible as a number.
   */
  requestedAt: number;
}

/** Client (browser) -> Daemon, over a per-session WebSocket. */
export type ClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | {
      type: "permission";
      requestId: string;
      decision: PermissionDecision;
      /**
       * Free text handed back to the agent as the tool result. A bare denial
       * usually just makes the agent retry the same call, so the reason is
       * what turns "no" into a redirect (DRY-50).
       */
      reason?: string;
    };

/** Daemon -> Client, over a per-session WebSocket. */
export type ServerMessage =
  | {
      type: "replay"; // one-shot scrollback dump on attach
      data: string;
      /**
       * The PTY's size when this was sent (DRY-101) — the width the tail of `data`
       * was DRAWN at, which is not the width of the pane about to receive it.
       *
       * The bytes are cursor movements as much as text: a prompt that redraws
       * itself with "up two lines, clear, rewrite" means those numbers for the
       * width it ran at, and written into a terminal of a different width it
       * lands on the wrong rows — stacked prompts, split lines, a truncated
       * right-hand segment. So a pane replays at THIS size and only then fits
       * itself, which is what resizing a live terminal is and what an app already
       * knows how to answer (SIGWINCH). Optional because a daemon older than this
       * doesn't send it, and the pane then does what it always did.
       */
      cols?: number;
      rows?: number;
    }
  | { type: "data"; data: string } // live PTY output
  | { type: "status"; status: SessionStatus; exitCode?: number }
  | { type: "idle"; idle: boolean } // agent yielded its turn (Stop hook) / resumed
  | ({ type: "permission-request" } & PendingGate)
  | {
      type: "permission-resolved";
      requestId: string;
      decision: PermissionDecision | "timeout";
    }
  /**
   * The PTY changed size (DRY-106). Sent ONLY to a client holding a read token:
   * it has no pane of its own to fit, so nothing else would tell it to redraw.
   */
  | { type: "size"; cols: number; rows: number };

/**
 * Daemon -> Client, over the shell-wide event stream (SSE `/api/events`).
 *
 * Deliberately not a per-session socket: its whole reason to exist is that a
 * minimized window unmounts its pane and closes the only socket the session
 * had, leaving a gate broadcasting to nobody (DRY-50). This stream's lifetime
 * is the shell's, so it carries every session's gates whether or not that
 * session has a window open.
 */
export type EventMessage =
  /**
   * The complete set of open gates, sent once when a stream opens. A client
   * REPLACES its state with this rather than merging it.
   *
   * A stream of gate-opens alone is not enough to stay correct: any resolution
   * that happens while the stream is down is never delivered, so a client that
   * merely accumulates would keep gates for sessions that are long gone,
   * held-time ticking up. The dev daemon runs under `--watch` and restarts on
   * every save, so that outage is the common case, not the exotic one.
   */
  | {
      type: "gate-snapshot";
      /**
       * The daemon's clock at send. `requestedAt` is stamped daemon-side, and
       * the browser may be on another machine entirely (config.ts binds
       * 0.0.0.0 for exactly that), so a client subtracting its own Date.now()
       * reports the clock skew as held-time. Held-time is the signal a wedge
       * is read from, so it has to be measured against one clock.
       */
      serverNow: number;
      gates: { sessionId: string; gate: PendingGate }[];
    }
  | { type: "gate-open"; sessionId: string; gate: PendingGate }
  | {
      type: "gate-resolved";
      sessionId: string;
      requestId: string;
      decision: PermissionDecision | "timeout";
    }
  /**
   * A session reached its terminal state (DRY-64).
   *
   * Exit was WebSocket-only until now — `{type:"status", status:"exited"}` to
   * whoever happened to be attached — so a client that only wanted to know a
   * run had ended either held a socket per session purely to hear it, or polled
   * `GET /api/sessions` on a timer and read one field off every record.
   *
   * A notification of an ending, NOT a patch for the record you hold. `idle`,
   * `failure` and `handoff` all move at exit too, and the last of them is
   * written after this fires, so a consumer that merged these fields into a
   * cached `SessionInfo` would hold one claiming a finished run is still idle
   * and still has no handoff. Anything past "it ended, and how" is a re-read.
   *
   * `sessionId` rather than `id` because every other variant in this union says
   * `sessionId`, and a client switching on `type` should not have to remember
   * which arm renamed it.
   *
   * There is no catch-up frame beside `gate-snapshot`, and the reason is not
   * that nothing is ever missed — it is that the two misses differ. A gate
   * resolved while the stream was down is gone for good; an ordinary exit
   * leaves the session sitting in the registry, so a consumer that missed the
   * frame still finds it, terminal state and all, in `GET /api/sessions`.
   *
   * The exception, stated rather than papered over: `/kill` drops a session
   * from the registry synchronously (DRY-60), so for a killed run this frame is
   * everything the stream and the list will ever say — miss it and the session
   * is merely absent from the next poll, with no exit code to be had. (A
   * database tier still files a history row, but that is another surface and
   * one the file tier hasn't got.) Survivable because a kill is something a
   * client asked for, and most of why `endReason` rides here rather than being
   * left to be inferred from `exitCode`.
   */
  | {
      type: "session-exit";
      sessionId: string;
      /** Always `exited`; carried so the frame reads as a status on its own. */
      status: SessionStatus;
      /**
       * The child's exit code — with two values that are not the child's.
       *
       * `-1` is the daemon's own: a supervisor that vanished without an exit
       * frame, i.e. the session ended and nobody can say how (`link.ts`). It is
       * not a POSIX code and a consumer branching on the number needs to know
       * that. `null` means no code was ever recorded, which today's only
       * emitter cannot produce — kept because the field mirrors
       * `SessionInfo.exitCode`, and inventing a number there would be worse.
       *
       * Either way, `endReason` is the field to branch on.
       */
      exitCode: number | null;
      /**
       * Finished, failed, or stopped on purpose — the distinction `exitCode`
       * cannot make and the one every surface here has been burned by.
       *
       * Signalling a process exits it 129/137/143, so a consumer inferring
       * failure from a non-zero code reports every deliberate stop as a crash:
       * DRY-49's trap 2, which put "nobody was watching, please pick it up" on
       * the tickets of runs somebody stopped by hand, and DRY-56's trap 3 in a
       * tombstone. Only the daemon holds what separates them (`stoppedByRequest`
       * is set by `/kill` before the signal), so a client cannot re-derive it
       * from anything on the wire — least of all for a killed session, whose
       * registry entry is gone before the exit lands.
       */
      endReason: SessionEndOutcome;
    }
  /**
   * A session's tool list grew, or one row changed state (DRY-110). Upsert by
   * `call.id`. Sent to whoever may SEE the session, so it carries the summary
   * row and never tool input. No catch-up frame: read
   * `GET /api/sessions/:id/tools` after (re)connecting.
   */
  | { type: "tool-call"; sessionId: string; call: ToolCall };

/**
 * How Drydock answered one tool call (DRY-110).
 *
 * `ungated` — reported, never put to anyone (a Read), or left to the CLI under
 *   `auto` or `dontAsk`, which may still refuse it (DRY-129).
 * `waiting` — a gate is open.
 * `approved` / `denied` — Drydock said so; `decidedBy` says who or what.
 * `unanswered` — nobody answered here: a supervised gate timed out to the CLI's
 * own prompt, or the session or daemon ended first. NOT a yes or a no.
 */
export type ToolCallState = "ungated" | "waiting" | "approved" | "denied" | "unanswered";

/** `mode` is the permission mode, `auto`'s block included; `timeout` only ever denies. */
export type ToolCallDecider = "user" | "mode" | "always-allow" | "timeout";

export interface ToolCall {
  /** The CLI's `tool_use_id` where it sends one. */
  id: string;
  tool: string;
  /** A few characters: a file's name, a command's verb. Absent rather than unsafe. */
  target?: string;
  /** Epoch ms first seen, on the daemon's clock. */
  at: number;
  state: ToolCallState;
  decidedBy?: ToolCallDecider;
}

/** `GET /api/sessions/:id/tools` (DRY-110). */
export interface ToolHistoryResponse {
  id: string;
  /** The daemon's clock, to measure `at` against. */
  serverNow: number;
  /** The most rows a session keeps. */
  cap: number;
  /**
   * What this session's hooks report, so a short list is not read as a quiet
   * agent. `gated`: only Bash, edits, writes, WebFetch and any other call
   * that prompted. `reported`: those plus reads, searches, subagents and allowed MCP
   * calls (autonomous runs). `none`: not a Claude Code session.
   */
  coverage: "gated" | "reported" | "none";
  /** Newest first. */
  calls: ToolCall[];
}

/**
 * How a session ended, in the vocabulary the daemon can actually establish.
 *
 * `finished` is not a claim of success beyond "exited 0" — the Stop hook's
 * "ended turn" is a run-level notion (DRY-49) and deliberately absent here,
 * since a process that hands back its turn has not exited at all.
 *
 * The persisted twin, `SessionEndReason` (`state/types.ts`), extends this with
 * `unknown` for a row that was never stamped. A live ending always has one, so
 * the wire type does not carry a case a client would have to handle and could
 * never receive.
 */
export type SessionEndOutcome = "finished" | "failed" | "stopped";

export type SessionStatus = "running" | "exited";

/**
 * Who started a run (DRY-49). Rendered on every rail card.
 *
 * No `sched`: the design shows one, but nothing in Drydock schedules anything,
 * and a card that can display a state the product cannot produce is a lie with
 * a shape. `agent` is accepted by the spawn API today but nothing sends it yet —
 * that's DRY-46/DRY-34's launch surface.
 */
export type RunOrigin = "you" | "agent";

/**
 * How much a session may do without asking (DRY-49). `manual` gates every
 * gated tool through Drydock; `acceptEdits` lets the CLI take edits inside the
 * working directory but still stops for Bash and WebFetch; the rest are hands-off, where Drydock raises no
 * gate of its own and only the CLI's own prompt can.
 *
 * On the wire because the rail must not imply a run will ask you something
 * when its mode means it won't: `dontAsk` never does, `bypassPermissions` and
 * `auto` only now and then.
 */
export type PermissionMode =
  | "manual"
  | "acceptEdits"
  | "auto"
  | "bypassPermissions"
  | "dontAsk";

/**
 * Who can see a session once more than one person can sign in (DRY-27).
 *
 * `private` is the default: yours, and no other account lists it or attaches to
 * it. It is about accounts only: a read token sees a ticketed run either way
 * (DRY-106).
 * `public` is the deliberate opposite — a run started where everyone can watch
 * it, which is the point of pushing work at a shared daemon rather than running
 * it on your own laptop.
 *
 * Present in every posture, including the single-account ones where it cannot
 * yet mean anything. That is on purpose: it lives in the session's metadata,
 * which survives daemon restarts, so a session spawned today keeps its answer
 * on the day multi-user is switched on rather than needing one invented for it.
 */
export type SessionVisibility = "private" | "public";

/**
 * Why an autonomous run ended badly, carried on the card so a failure can be
 * triaged without opening anything (DRY-49).
 */
export interface RunFailure {
  /** Epoch ms the run was declared failed. */
  at: number;
  /** One clause, already human-readable — it goes straight onto the card. */
  reason: string;
  /**
   * The last non-empty line the process printed. Deliberately NOT called
   * stderr: a PTY merges stdout and stderr into one stream, so the daemon
   * cannot tell them apart and shouldn't claim to.
   */
  lastLine?: string;
}

/** Session summary returned over the HTTP control API. */
export interface SessionInfo {
  id: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  /** Tracker ticket key this session was spawned for, if any. */
  ticket?: string;
  /** Isolated git worktree path this session runs in (DRY-15), if any. */
  worktree?: string;
  /** Branch checked out in that worktree (e.g. `agent/DRY-15`). */
  branch?: string;
  /**
   * The agent session this one is the co-located zsh of (DRY-101).
   *
   * A workspace (DRY-21) is one window over TWO sessions, and until this field
   * the only record of which zsh belonged to which agent was the window entry in
   * the saved desk — the DESK's memory, not the daemon's. Any client that lost
   * that entry (a second tab writing its own view back, a wiped mirror) then saw
   * a shell PTY with no window and gave it one, so a reload came back with every
   * workspace as two. Recorded at spawn instead, on the session, where it
   * survives a daemon restart with the rest of the index and cannot be
   * overwritten by whichever browser saved last.
   *
   * Set only on the shell. A client reads the pairing off the list: a shell
   * whose `companionOf` is listed belongs to that agent's window and gets none.
   */
  companionOf?: string;
  status: SessionStatus;
  exitCode: number | null;
  /** Agent has yielded its turn and is waiting on the user (Stop hook). */
  idle: boolean;
  cols: number;
  rows: number;
  createdAt: number;
  pendingPermissions: number;
  // --- autonomous runs (DRY-49) ---
  /**
   * This session runs unattended: it has a card on the rail rather than a
   * window, and it holds gates for an hour instead of five minutes.
   *
   * It lives on the SESSION, not in the saved workspace, and that is the whole
   * trick: the rail rebuilds from /api/sessions on load, so a run is autonomous
   * because the daemon says so — not because a browser remembered. DRY-28's
   * workspace payload needs no change at all.
   */
  autonomous: boolean;
  origin: RunOrigin;
  /** What this session is allowed to do without asking. */
  permissionMode: PermissionMode;
  /**
   * The account this session belongs to (DRY-27). Absent on a daemon with auth
   * off, where there is one owner and naming them says nothing.
   */
  owner?: string;
  /** Display name of that account, so a shared desk can label a card. */
  ownerName?: string;
  /** Whether anybody else can see this run — see SessionVisibility. */
  visibility?: SessionVisibility;
  /**
   * What the agent is doing right now, in one clause ("editing src/foo.ts").
   * Fed by the reporting PreToolUse hook; absent until the first tool call,
   * which is exactly what the rail reads as "starting".
   */
  activity?: string;
  /**
   * The model the CLI last named in a hook (DRY-110). Absent until one has, and
   * for anything that isn't Claude Code; never guessed from the arguments.
   */
  model?: string;
  failure?: RunFailure;
  /** Absolute path of the handoff document written when the run ended. */
  handoff?: string;
}

/**
 * A session as a read token sees it (DRY-106): `GET /api/sessions` for a caller
 * that may only watch.
 *
 * Every field is listed and filled in by hand, so adding one to `SessionInfo`
 * sends nothing here until somebody decides it should. Left out on purpose:
 * `args`, `cwd` and `handoff`, and the owner's account id and `visibility`, which
 * mean nothing to a caller that is not an account. That does not keep host paths
 * from it: `worktree` is sent, and where a run has one it is also its cwd.
 */
export interface ReaderSessionInfo
  extends Pick<
    SessionInfo,
    | "id"
    | "title"
    | "command"
    | "ticket"
    | "branch"
    | "worktree"
    | "status"
    | "exitCode"
    | "idle"
    | "cols"
    | "rows"
    | "createdAt"
    | "pendingPermissions"
    | "autonomous"
    | "origin"
    | "permissionMode"
    | "ownerName"
    | "activity"
    | "failure"
    | "model"
  > {
  /**
   * How it ended, once it has, for a consumer that was away for the
   * `session-exit`. A killed session leaves the list at once, so `stopped` in
   * practice only ever arrives on that event.
   */
  endReason?: SessionEndOutcome;
}
