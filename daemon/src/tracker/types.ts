// Tracker-provider abstraction (DRY-10).
//
// The sidebar + Ctrl+K palette depend on this interface, never on a concrete
// tracker. Switch backends (Switchyard at home, Jira at work) by host config
// with no UI branching. Credentials live in the daemon/host config and never
// reach the browser — the shell only ever talks to the daemon's /api/tracker/*.
//
// (The browser-facing subset of these types is mirrored in
// shell/src/lib/tracker.ts — keep them in sync, same as protocol.ts.)

/**
 * Stable status bucket every provider normalizes to. The shell colors status
 * dots by this, so it must never carry provider-specific values. Providers map
 * their own status taxonomy (Switchyard categories, Jira statusCategory, …)
 * onto these.
 */
export type TicketCategory =
  | "backlog"
  | "planning"
  | "in_progress"
  | "review"
  | "blocked"
  | "done";

/**
 * What an agent may finish alone on a ticket (DRY-99) — Switchyard's
 * `review_mode`, named the same on purpose so a grep across both repos finds
 * both ends.
 *
 *   evidence  run it to completion unattended and open the PR
 *   decision  write the plan, then STOP — a human decides before any code exists
 *   full      not finished alone: the human is in the loop, merge included
 *
 * "Not classified" is not a member: it is `null` on `Ticket.reviewMode`, because
 * it is a different KIND of answer — see there.
 */
export type ReviewMode = "evidence" | "decision" | "full";

/** Normalized ticket shape the sidebar/palette render. Provider-agnostic. */
export interface Ticket {
  key: string; // e.g. "ARGY-89"
  title: string;
  status: { category: TicketCategory; label: string };
  /**
   * How much an agent may do with this ticket unattended (DRY-99). THREE states,
   * and collapsing any two of them is the bug:
   *
   *   undefined  the provider has no such concept (Jira, the fixture) — or an
   *              older Switchyard that predates the field. Nothing was said, so
   *              the host's ordinary prompt applies.
   *   null       the tracker HAS the concept and this ticket is not classified.
   *              Switchyard's rule is "ask, never assume — unset is not
   *              evidence", so this must not be treated as `undefined`: doing
   *              so runs an unclassified ticket unattended, which is the exact
   *              failure the field exists to prevent.
   *   a mode     stated on the ticket.
   *
   * Optional and absent from the JSON for `undefined`, present as `null` for
   * unclassified — `JSON.stringify` keeps the two apart, which is what carries
   * the distinction to the shell.
   */
  reviewMode?: ReviewMode | null;
  /** Grouping bucket for the sidebar (repo name, or project key as fallback). */
  repo: string;
  /** Ticket type, when the provider exposes it (epic / task / bug / …). */
  type?: string;
  /**
   * Parent ticket, when this one hangs off something (DRY-13). Carries the
   * title, not just the key, on purpose: a child can still arrive without its
   * epic — the parent may sit outside the configured project scope, or the
   * provider may not be able to express "epics too" (older Jira DC, where the
   * link is a per-instance custom field). Providers exempt epics from the
   * backlog exclusion so this is the exception rather than the rule, but when
   * it happens the title lets the sidebar head the group with a real name
   * instead of a bare key.
   *
   * `type` is the parent's own type where the provider exposes it (Jira does;
   * Switchyard's inline parent doesn't). The sidebar uses it to tell an
   * epic parent from a task parent when the parent itself isn't loaded.
   */
  parent?: { key: string; title?: string; type?: string };
  /**
   * For an epic: how its children break down by status, across ALL of them
   * rather than the ones this pull happened to return (DRY-13).
   *
   * Counting the loaded children instead would be free, and useless in the
   * case that matters: the sidebar excludes the backlog, so an epic whose work
   * hasn't started yet loads zero children and its row says nothing at all.
   * Getting the real numbers costs one extra request on Jira (`parent in (…)`
   * for every epic at once) and one per epic on Switchyard, whose list filter
   * has no OR — small either way, since it's scoped to epics.
   *
   * Optional because a provider that can't answer should degrade to the
   * loaded-children rollup, not break.
   */
  childStats?: { total: number; byCategory: Partial<Record<TicketCategory, number>> };
  /** Primary label/tag, surfaced as a chip in the sidebar. */
  tag?: string;
  /** Assignee, when the provider exposes one. Absent = unassigned. */
  assignee?: { id?: string; name: string };
  url?: string;
}

/**
 * One comment off a ticket's thread (DRY-53), normalized across providers.
 *
 * Deleted comments are dropped by the provider rather than carried with a flag:
 * the only consumer is agent context, and a retracted comment is exactly the
 * thing not to brief an agent from.
 */
export interface TicketComment {
  /** Display name of whoever wrote it — "claude" and a human read differently. */
  author?: string;
  /**
   * Timestamp exactly as the provider wrote it — ISO-8601-ish, but Switchyard
   * separates with a space and Jira offsets with `+0000`. Rendering parses it
   * best-effort and falls back to the raw string, so no provider has to
   * normalize a field whose only job is to orient a reader in time.
   */
  createdAt?: string;
  body: string;
}

/**
 * What a `getTicket` caller actually needs (DRY-53).
 *
 * `thread` buys the comment history and the walk up to the epic, which cost
 * extra tracker round trips: up to two on Switchyard, whose single-ticket
 * endpoint hands back a bare parent UUID, plus a comment page on Jira. So it is
 * opt-in rather than a tax on every ticket click — but the panel opts in now
 * (DRY-76, `/api/tracker/ticket/<KEY>?thread=true`), because the human deciding
 * whether to spawn an agent was reading a description the thread had already
 * overtaken while the agent's own brief had the correction. The caller that
 * still doesn't ask is the workspace drawer, which renders the description
 * alone.
 */
export interface TicketDetailOptions {
  thread?: boolean;
}

/** Ticket plus the body pulled into a spawned agent's context. */
export interface TicketDetail extends Ticket {
  description: string;
  project: string;
  labels: string[];
  /**
   * The comment thread, oldest first (DRY-53). House style records decisions,
   * design reviews and handoffs as comments, so on any ticket with history this
   * — not `description` — is where current state lives. The window that
   * actually reaches an agent is chosen at format time (tracker/context.ts);
   * providers return what they have.
   *
   * `commentCount` is the thread's TRUE length, which is not `comments.length`
   * whenever a provider capped its fetch. Both readers need the real number to
   * say they are looking at a window rather than the whole record — the
   * formatter to the agent, and since DRY-76 the ticket panel to the human.
   *
   * Optional on purpose: a provider that can't answer omits both, and the
   * formatter emits no activity section at all rather than an empty one that
   * reads as "nobody has commented".
   */
  comments?: TicketComment[];
  commentCount?: number;
  /**
   * Nearest ancestor of type epic (DRY-53), when there is one and the provider
   * could resolve it. `parent` (inherited from Ticket) is the IMMEDIATE parent;
   * these differ for a subtask, whose epic sits two rungs up
   * (epic → task/bug/spike → subtask), and coincide for a task under an epic —
   * the formatter dedupes that case.
   *
   * Keys only, deliberately: enough for an agent to look the epic up and check
   * its work against the plan, without paying for the epic's body on every
   * spawn. The title rides along because both providers hand it over for free.
   */
  epic?: { key: string; title?: string };
}

export interface Project {
  key: string;
  name: string;
  repo?: string | null;
  color?: string | null;
}

export interface TicketQuery {
  project?: string;
  /**
   * Scope to these project keys (DRY-30). Unset/empty = no project filter —
   * which against a corporate tracker means "everything"; the server layer
   * defaults this from DRYDOCK_TRACKER_PROJECTS so an unscoped pull only
   * happens when the host explicitly configured none.
   */
  projects?: string[];
  /** Only non-closed tickets (the default for the sidebar). */
  open?: boolean;
  /**
   * Include backlog-bucket tickets in an `open` query. OFF by default
   * (DRY-30): a big tracker's backlog dwarfs the actionable set, so providers
   * must exclude it in the upstream query (JQL / status param), not
   * post-filter what was already pulled.
   */
  includeBacklog?: boolean;
  /**
   * Only children of this ticket, given by KEY (DRY-83) — the sidebar expanding
   * an epic to the work under it.
   *
   * A separate axis from `projects`/`includeBacklog` rather than a filter over
   * them, because the pull those describe deliberately excludes the backlog
   * bucket: an epic whose work hasn't started has every child excluded, so the
   * row had nothing to expand at exactly the moment somebody wanted it. Reaching
   * those children through the backlog toggle means pulling the whole backlog
   * (~29 tickets to 250+ on a real tracker) to see two epics' worth.
   *
   * A key and not the provider's internal id, because the shell only ever has
   * keys — Switchyard's UUID is deliberately not exposed (see `SwitchyardTicket.id`),
   * so that provider resolves the key itself. Jira's JQL takes the key directly.
   *
   * Scoping: providers must honour `open`/`includeBacklog` alongside it. The
   * sidebar asks for every non-closed child, which makes the row count equal the
   * rollup's non-done segments — a number the user can check against the bar
   * above it — and keeps the query bounded by open work rather than by years of
   * closed children, which is what makes the child-stats query cappable.
   */
  parent?: string;
  text?: string;
  limit?: number;
}

/**
 * Optional, capability-gated writes.
 *
 * `comment` here is the WRITE, and it belongs to DRY-49 — posting an autonomous
 * run's outcome back to its ticket. It is not the comment thread the rest of
 * this file is full of: that is DRY-53 READING an existing ticket to brief an
 * agent, it needs no capability (a provider with no thread to give just omits
 * it), and it flows the opposite way. Only the write can be unavailable, which
 * is why only the write is gated — the fixture provider advertises
 * `comment: false` so the zero-config default proves a run's record stands up
 * without a tracker at all.
 *
 * The reader is `runs.ts`, and only `runs.ts`. This used to say "the UI hides
 * what a provider can't do", which was never true of `comment` and is not true
 * of `transition` either: the flags are shipped to the browser on
 * `/api/tracker/info` and the shell reads neither. Nothing renders differently
 * for a provider that can't comment — which is defensible, since the surface
 * that would (the rail's terminal state) is required to stand alone anyway
 * (DRY-73).
 */
export interface TrackerCapabilities {
  comment: boolean;
  transition: boolean;
  /** Keeps track of which agent sessions are live on a ticket (DRY-107). */
  presence: boolean;
}

/** One session's state, whole rather than a delta. The wire shape of SWY-624. */
export interface PresenceReport {
  source: "drydock";
  host: string;
  /** `SessionInfo.id`, which survives a daemon restart. */
  session_ref: string;
  state: "working" | "waiting" | "done";
  /** With `waiting` only. */
  waiting_on?: "permission" | "turn";
  /** The tracker has this session as ended and it is running. Never with `done`. */
  resume?: boolean;
  /** The daemon's own comment covers this ending. With `done` only. */
  ending_commented?: boolean;
}

/**
 * A tracker that ANSWERED, with the status it answered with (DRY-48).
 *
 * The distinction this exists to make is between a tracker that could not be
 * reached and one that told us no. `/healthz` reports the tracker as degraded
 * when a call fails, and without a status it would have to treat a 404 for a
 * ticket key somebody mistyped in the palette as an outage — a health endpoint
 * accusing a perfectly reachable Jira, and (with nothing else necessarily
 * polling) going on accusing it. See `TrackerWatch` in ../health.ts for which
 * statuses count as which.
 *
 * What a caller sees is deliberately unchanged from the plain `Error` this
 * replaced — including `String(err)`, which is why `name` is left alone rather
 * than set to the class name as a subclass usually would. That string is what
 * the routes put in a 502 body and what `stale.error` carries to every sidebar
 * poll (DRY-72), i.e. it is rendered to a person; "TrackerHttpError: jira
 * /search -> 500" tells them nothing the old text didn't and costs them a word
 * of jargon. jira.ts's Cloud/DC probes also match `-> 404` / `-> 400` on it to
 * decide which API a deployment has. New code should read `.status`; those were
 * left alone because a probe that works against a real instance is not worth
 * re-testing for tidiness.
 */
export class TrackerHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The tracker's own machine-readable reason, where it gives one. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/**
 * One issue tracker. The shell depends on this, not on Switchyard or Jira.
 * `comment` / `transition` are optional and advertised via `capabilities`.
 *
 * Mind the direction of travel, since comments appear on both sides of this
 * interface: `getTicket({ thread: true })` reads a thread INTO a spawning agent
 * (DRY-53), `comment()` writes what that agent did back OUT (DRY-49).
 */
export interface TrackerProvider {
  readonly id: string; // 'switchyard' | 'jira' | 'fixture'
  readonly name: string; // display name for the sidebar header
  readonly capabilities: TrackerCapabilities;

  listProjects(): Promise<Project[]>;
  listTickets(q: TicketQuery): Promise<Ticket[]>; // sidebar (grouped by repo in the shell)
  searchTickets(text: string, projects?: string[]): Promise<Ticket[]>; // Ctrl+K palette / search endpoint
  getTicket(key: string, opts?: TicketDetailOptions): Promise<TicketDetail>;

  /**
   * Post to a ticket's thread — in practice an autonomous run's outcome
   * (DRY-49, `runs.ts`), which is the only caller.
   *
   * Best-effort by contract, not by accident: the caller fires this without
   * awaiting it and swallows the rejection, because the durable record of a run
   * is the handoff document on disk and this is a pointer to it. Never make
   * anything depend on it having landed.
   */
  comment?(key: string, body: string): Promise<void>;
  transition?(key: string, to: string): Promise<void>;
  /** Say what one session on this ticket is doing (DRY-107); presence.ts is the only caller. */
  presence?(key: string, report: PresenceReport, timeoutMs: number): Promise<void>;
  /**
   * Has the tracker claimed run `runId` on this ticket, for this daemon, with no
   * session on it yet (DRY-139)? A start with a start token is refused unless it
   * answers `claimed`. Throws when the tracker could not be asked.
   */
  claim?(key: string, runId: string): Promise<{ claimed: true } | { claimed: false; why: string }>;
  /** Add what was learned about a claimed run after it started (DRY-140). */
  updateRun?(runId: string, patch: RunPatch, timeoutMs: number): Promise<void>;
  /** Say how a run ended (DRY-140). Repeating the same outcome is accepted. */
  endRun?(runId: string, end: RunEnding, timeoutMs: number): Promise<void>;
}

export interface RunPatch {
  session_ref?: string;
  host?: string;
  branch?: string;
  usage_session_id?: string;
}

export interface RunEnding {
  outcome: "finished" | "failed" | "stopped";
  /** Required with `failed`. */
  reason?: string;
}

/** What the shell needs to know about the active provider (no credentials). */
export interface TrackerInfo {
  id: string;
  name: string;
  capabilities: TrackerCapabilities;
  /**
   * Host-configured default project scope (DRYDOCK_TRACKER_PROJECTS, DRY-30).
   * The sidebar renders these as fixed chips; empty = unscoped.
   */
  projects: string[];
}
