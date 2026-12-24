// Browser-side tracker client (DRY-10). Talks only to the daemon's
// /api/tracker/* — never to Switchyard/Jira directly, so credentials stay
// host-side. The types here mirror the browser-facing subset of
// daemon/src/tracker/types.ts — keep them in sync (same as protocol.ts).
import { DAEMON_HTTP, expectList, getJson } from "./daemon.js";

export type TicketCategory =
  | "backlog"
  | "planning"
  | "in_progress"
  | "review"
  | "blocked"
  | "done";

/** What an agent may finish alone on a ticket (DRY-99). See daemon/src/tracker/types.ts. */
export type ReviewMode = "evidence" | "decision" | "full";

export interface Ticket {
  key: string;
  title: string;
  status: { category: TicketCategory; label: string };
  repo: string;
  /**
   * THREE states, and `undefined` is not `null` (DRY-99): absent means the
   * tracker has no such concept, `null` means it does and this ticket isn't
   * classified. The daemon's copy of this field says why they must not be merged.
   */
  reviewMode?: ReviewMode | null;
  type?: string;
  /** Parent ticket (DRY-13). See daemon/src/tracker/types.ts for why the title rides along. */
  parent?: { key: string; title?: string; type?: string };
  /** For an epic: its children by status, across all of them (DRY-13). */
  childStats?: { total: number; byCategory: Partial<Record<TicketCategory, number>> };
  tag?: string;
  assignee?: { id?: string; name: string };
  url?: string;
}

/** One comment off a ticket's thread (DRY-53). See daemon/src/tracker/types.ts. */
export interface TicketComment {
  author?: string;
  createdAt?: string;
  body: string;
}

export interface TicketDetail extends Ticket {
  description: string;
  project: string;
  labels: string[];
  /**
   * Comment thread, oldest first, and the thread's TRUE length (DRY-53).
   *
   * `commentCount` is NOT `comments.length` — they differ whenever the provider
   * capped its fetch, which is the whole reason both fields exist. Jira pages
   * `comment` oldest-first and the provider re-fetches from the tail, so what
   * arrives on a long thread is the NEWEST N of `commentCount`; anything
   * rendering this has to say "showing 3 of 11" rather than imply it has the
   * lot. (Switchyard counts what it kept, so there the two agree.)
   *
   * Populated only when the request asked: `getTicket(key, {thread: true})`
   * sends `?thread=true` (DRY-76). They cost extra tracker round trips — up to
   * two on Switchyard, whose single-ticket endpoint hands back a bare parent
   * UUID and so drags the ancestry walk along — so the callers that render none
   * of it (the workspace drawer) still open for one GET.
   */
  comments?: TicketComment[];
  commentCount?: number;
  /** Nearest ancestor epic, when the provider could resolve one (DRY-53). Needs `{thread: true}`. */
  epic?: { key: string; title?: string };
}

export interface TrackerInfo {
  id: string;
  name: string;
  /**
   * What the provider can WRITE. `comment` is DRY-49 posting a run's outcome
   * back to a ticket — not the `comments` thread above, which is DRY-53 reading
   * one and is always available.
   *
   * Carried, not consumed: nothing in the shell reads either flag (DRY-73). It
   * stays on the type because it is part of what `/api/tracker/info` returns and
   * dropping it would make this mirror of the daemon's shape a lie — but don't
   * write a comment here claiming the UI branches on it. It doesn't.
   */
  capabilities: { comment: boolean; transition: boolean; presence: boolean };
  /** Host-configured default project scope (DRY-30); empty = unscoped. */
  projects: string[];
}

/** Status-dot colors, keyed by normalized category (design tokens from DRY-9). */
export const CATEGORY_COLOR: Record<TicketCategory, { c: string; g: string }> = {
  in_progress: { c: "#d6a651", g: "#d6a65166" },
  review: { c: "#7f9fd6", g: "#7f9fd655" },
  done: { c: "#5fb98a", g: "#5fb98a77" },
  blocked: { c: "#d57a6e", g: "#d57a6e55" },
  planning: { c: "#6a737f", g: "#6a737f55" },
  backlog: { c: "#6a737f", g: "#6a737f55" },
};

/** Tag/label chip colors, matching the prototype's palette. */
export const TAG_COLOR: Record<string, string> = {
  frontend: "#c9b15a",
  backend: "#7a9e6b",
  infra: "#6fa0a8",
  epic: "#8b7fd6",
  ai: "#d6a651",
};

export function tagColor(tag?: string): string {
  return (tag && TAG_COLOR[tag]) || "#6a737f";
}

export async function getTrackerInfo(): Promise<TrackerInfo> {
  const info = await getJson<TrackerInfo>(`${DAEMON_HTTP}/api/tracker/info`);
  // `name` renders as `name.toUpperCase()`, so a body without one is a crash in
  // the sidebar's template rather than an error the caller can absorb (DRY-51).
  if (typeof info.name !== "string") throw new Error("daemon returned no tracker name");
  return info;
}

export interface TicketScope {
  /**
   * Project keys to pull (DRY-30). Omitted/empty = let the daemon apply its
   * host default (DRYDOCK_TRACKER_PROJECTS); passing keys overrides it, so the
   * caller sends the FULL effective list (host defaults + user-added).
   */
  projects?: string[];
  /** Pull backlog-bucket tickets too. Off by default (DRY-30). */
  backlog?: boolean;
}

/**
 * How often the sidebar re-pulls (DRY-17). Lives here rather than at the poll
 * because the budget below has to be picked against it — see why.
 *
 * Since DRY-72 this is the FLOOR, not the fixed rate: the poll backs off while
 * the daemon is unreachable. Backoff may only ever lengthen it, which is what
 * keeps the pairing below intact.
 */
export const TICKET_POLL_MS = 20_000;

/**
 * Ceiling on that backoff (DRY-72). Long enough that a daemon down for an hour
 * isn't polled 180 times, short enough that coming back is noticed without a
 * reload — the sidebar is a live surface, and a two-minute wait to discover the
 * tracker is healthy again is at the edge of what reads as "still working".
 */
export const TICKET_POLL_MAX_MS = 120_000;

/**
 * Budget for a ticket pull (DRY-55).
 *
 * Load-bearing, not hygiene. A tracker that REFUSES connections fails fast and
 * the daemon 502s; a tracker that accepts and then goes silent — the partition
 * shape CLAUDE.md insists is the realistic one — hangs, and when this was
 * written neither provider's `req()` carried a deadline, so the daemon's route
 * never answered. Without a ceiling here that becomes the shell's deadline too:
 * the pull never settles, so it neither resolves nor throws, `loadTickets`'s catch never runs, and the
 * sidebar sits on the "No tickets match." this whole feature exists to remove —
 * with its spinner latched, because `finally` never runs either.
 *
 * **It must be meaningfully SHORTER than `TICKET_POLL_MS`, and that pairing is
 * the whole subtlety.** `loadTickets` guards every outcome on an epoch so a
 * slow pull can't overwrite a newer one. Set the budget equal to the interval
 * and each hung pull aborts at the same instant the next tick supersedes it, so
 * the guard rejects the failure — every time, forever. Symptom: a hung tracker
 * reports nothing at all and the spinner never stops, which is indistinguishable
 * from the bug this constant exists to fix. Measured, not reasoned about: at
 * 20s/20s the harness's hang case failed exactly this way.
 *
 * **And meaningfully LONGER than the daemon's own pull deadline** (DRY-61),
 * which is the other half of the same pairing and was missing until then. Three
 * clocks, and the order between them decides which message a user reads:
 *
 *     DRYDOCK_TRACKER_LIST_TIMEOUT_MS (10s) < this (15s) < TICKET_POLL_MS (20s)
 *
 * Inverted — the browser giving up first — the daemon's deadline is never
 * observed by anyone and the sidebar renders "signal timed out", which names
 * neither the tracker nor anything actionable. This way round the daemon 502s
 * first with a sentence saying which tracker stopped answering and after how
 * long, and this budget goes back to being what it should always have been: the
 * guard for a DAEMON that isn't answering, not a tracker.
 *
 * 15s is that ordering with real margin on both sides — 5s for the daemon's 502
 * to be produced and rendered, 5s more before the next tick supersedes it —
 * rather than the tightest number that satisfies it. It was 12s when this
 * constant only had the poll interval to clear; DRY-61 gave it a floor as well
 * as a ceiling, and squeezing the daemon's deadline down to fit 12s instead
 * would cut honest pulls (a corporate Jira sidebar query with pagination and
 * child stats measured 5.7-6s in DRY-72).
 *
 * A pull that legitimately takes longer than any of this still degrades softly:
 * the last-good list stays, wearing the stale marker.
 *
 * The asymmetry with the daemon USED to be the sharp edge here: it had no
 * deadline of its own, so this aborted a request it went on serving, and the
 * next tick's fan-out piled on top. DRY-72 capped every tracker REQUEST and
 * DRY-61 capped the whole pull, so an ordinary poll no longer waits on a
 * tracker at all. This still guards the three paths that do: a cold daemon
 * cache, a forced refresh, and a daemon that isn't answering.
 */
const LIST_TIMEOUT_MS = 15_000;

/**
 * What a pull came back with (DRY-72).
 *
 * `stale` is the daemon saying "this list is real, but I couldn't refresh it" —
 * a case that did not exist before the daemon cached anything, because an
 * outage used to reach the browser as a failed fetch. It doesn't any more: the
 * daemon answers 200 from its last-good list, so without this field the
 * sidebar's stale marker and DRY-55's notice would both quietly stop appearing
 * while looking exactly like everything working.
 */
export interface TicketPull {
  tickets: Ticket[];
  /**
   * `reason` (DRY-84) is the daemon's own diagnosis: `failed` = a refresh threw,
   * `stalled` = refreshes are being asked for and aren't landing. It is
   * OPTIONAL because the shell and the daemon ship separately — the shell is an
   * nginx image (DRY-91) and the daemon a systemd unit, so a browser holding a
   * build older or newer than the daemon's is an ordinary Tuesday, not skew to
   * be crashed on. The wording the desk shows comes from `error` either way;
   * this is what a harness asserts on instead of prose.
   */
  stale?: { ageMs: number; error: string; reason?: "failed" | "stalled" };
}

export async function listTickets(
  open = true,
  scope: TicketScope = {},
  /**
   * Overrule the daemon's cache — the Refresh button and the outage Retry, and
   * nothing else. A poll must NOT set it: forcing on every tick would put the
   * uncached fan-out back and undo the whole of DRY-72.
   */
  force = false,
): Promise<TicketPull> {
  const params = new URLSearchParams({ open: String(open) });
  if (scope.projects?.length) params.set("projects", scope.projects.join(","));
  if (scope.backlog) params.set("backlog", "true");
  if (force) params.set("fresh", "true");
  // 502 here is the everyday case, not just version skew: the daemon answers
  // an unreachable tracker with `{error}`, which used to parse as a ticket list
  // and blank `tickets` into undefined — a crash in the sidebar's map (DRY-51).
  const body = await getJson<{ tickets?: Ticket[]; stale?: TicketPull["stale"] }>(
    `${DAEMON_HTTP}/api/tracker/tickets?${params}`,
    { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) },
  );
  return {
    tickets: expectList(body.tickets, "tickets"),
    ...(body.stale ? { stale: body.stale } : {}),
  };
}

/**
 * Every non-closed child of one ticket (DRY-83) — what expanding an epic in the
 * sidebar renders.
 *
 * Not a filter over the loaded set, which is what every other control in the
 * sidebar is. The pull excludes the backlog bucket (DRY-30) and only exempts the
 * EPICS in it, not their children, so an epic whose work hasn't started arrives
 * with no children at all and the row had nothing to expand — at exactly the
 * moment somebody wants to look inside it. The escape hatch until now was the
 * backlog toggle, which changes the pull for the whole sidebar: ~29 tickets to
 * 250+ on a real tracker, to reach two epics.
 *
 * `backlog: true` is therefore the point of the call, not a variation on it.
 * Asking for open children rather than all of them keeps the answer bounded by
 * live work instead of by years of closed tickets — the thing that makes the
 * child-STATS query cappable (DRY-72) — and makes the row count equal the
 * rollup's non-done segments, so the two surfaces can be checked against each
 * other instead of merely coexisting.
 *
 * Shares `LIST_TIMEOUT_MS` with the sidebar pull. The pairing that constant
 * documents (shorter than the poll interval) is about a poll superseding itself
 * and doesn't apply to a one-shot gesture, but the budget is the right size for
 * the same reason it is there: same daemon, same provider, and a hung tracker
 * must not leave the row spinning forever.
 */
export async function listEpicChildren(
  key: string,
  /**
   * Overrule the daemon's cache, exactly as `listTickets` does and for the same
   * reason (DRY-72 trap 3): this is Refresh reaching an epic somebody has open,
   * and a Refresh answered from a cache is a button that spins and changes
   * nothing. Set ONLY from there — an expansion joins the cache like any other
   * read, or opening an epic would cost a tracker round trip every time.
   */
  force = false,
): Promise<TicketPull> {
  const params = new URLSearchParams({
    parent: key,
    open: "true",
    backlog: "true",
  });
  if (force) params.set("fresh", "true");
  const body = await getJson<{ tickets?: Ticket[]; stale?: TicketPull["stale"] }>(
    `${DAEMON_HTTP}/api/tracker/tickets?${params}`,
    { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) },
  );
  // `stale` rides along here for exactly the reason it does on `listTickets`
  // (DRY-72 trap 2): the daemon answers this route from its last-good cache, so
  // a tracker outage arrives as a 200 with real-looking rows. Dropping the field
  // would make an expansion during an outage — and, worse, a Refresh during one
  // — indistinguishable from a healthy pull, which is DRY-55's silence in a
  // surface that has no other way to report.
  return {
    tickets: expectList(body.tickets, "tickets"),
    ...(body.stale ? { stale: body.stale } : {}),
  };
}

/**
 * Free-text search across every status inside the project scope — what the
 * sidebar reaches for when a term finds nothing in the pull (DRY-82).
 *
 * Shares `LIST_TIMEOUT_MS` with the two calls above, and it needs one MORE than
 * they do rather than less. This was the only tracker call in the shell with no
 * budget at all, and the sidebar serialises its searches behind one handle: a
 * request that never settles leaves that handle latched on a promise that will
 * never resolve, so no search runs again for the life of the page — the spinner
 * on the LIST is recoverable, this is not. The "shorter than the poll interval"
 * pairing that constant documents doesn't apply to a one-shot gesture, exactly
 * as `listEpicChildren` notes; the size is right for the same reason it is
 * there.
 */
export async function searchTickets(q: string, projects?: string[]): Promise<Ticket[]> {
  const params = new URLSearchParams({ q });
  if (projects?.length) params.set("projects", projects.join(","));
  const body = await getJson<{ tickets?: Ticket[] }>(
    `${DAEMON_HTTP}/api/tracker/search?${params}`,
    { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) },
  );
  return expectList(body.tickets, "tickets");
}

/**
 * One ticket, with its body.
 *
 * `thread` adds the comment history and the resolved epic (DRY-76). It is a
 * per-request choice because it costs the daemon extra tracker round trips and
 * this route is deliberately uncached — see the fields on `TicketDetail`.
 */
export async function getTicket(
  key: string,
  opts?: { thread?: boolean },
): Promise<TicketDetail> {
  const body = await getJson<{ ticket?: TicketDetail }>(
    `${DAEMON_HTTP}/api/tracker/ticket/${encodeURIComponent(key)}${opts?.thread ? "?thread=true" : ""}`,
  );
  if (!body.ticket) throw new Error("ticket not found");
  return body.ticket;
}

/**
 * Is this ticket an epic? `type` is the provider's own word for it, so the
 * comparison is case-insensitive: Switchyard says `epic`, Jira says `Epic`.
 */
export function isEpic(t: Pick<Ticket, "type">): boolean {
  return t.type?.toLowerCase() === "epic";
}

/** An epic and the loaded tickets that hang off it (DRY-13). */
export interface EpicNode {
  key: string;
  title: string;
  /**
   * The epic ticket itself — absent when a child names an epic the pull didn't
   * return. Providers exempt epics from the backlog exclusion (DRY-13), so this
   * means the epic is outside the configured project scope, or the provider
   * couldn't ask for it. Rows without one are grouping headers, not tickets:
   * the sidebar won't open a detail panel off them, because everything that
   * panel shows above the fold (status, repo) would have to be invented.
   */
  ticket?: Ticket;
  /** Children in the loaded set, before the sidebar's filters. */
  children: Ticket[];
  /** Children surviving the current filter — what actually renders. */
  shown: Ticket[];
  /** Did the epic row itself match the filter, as opposed to only its children? */
  self: boolean;
}

export interface RepoGroup {
  repo: string;
  epics: EpicNode[];
  /** Tickets in the group that hang off no epic. */
  loose: Ticket[];
  /**
   * Tickets in this group matching the current filter — the header count.
   * Deliberately not "rows rendered": an epic heading a group renders whether
   * or not it matched, and an epic named only by a child isn't a ticket at all,
   * so both appear without being counted. The header is answering "how much
   * work is in here", and scaffolding isn't work.
   */
  count: number;
}

/**
 * Identity of an epic's group within a repo. The same epic can head a group in
 * two repos when its children span components, so the repo is part of the key.
 *
 * Exported because the sidebar keys its expand/collapse state by the same
 * identity — two separators for one composite key is how they silently drift.
 * The separator is written `\u0000` and NOT as a literal byte: a raw NUL in
 * source makes git treat the whole file as binary, which costs the diff, blame
 * and grep. This repo has paid that once already (the sidebar's assignee
 * sentinel) and it compiles fine either way, so nothing catches it but this.
 */
export function epicNodeId(repo: string, epicKey: string): string {
  return `${repo}\u0000${epicKey}`;
}

/** Jira's stock subtask type is spelled "Sub-task"; Switchyard's is "subtask". */
const SUBTASK = /^sub-?tasks?$/;

/**
 * Would `t`'s parent be an epic? Trivial when the parent is loaded. When it
 * isn't we lean on the hierarchy (epic → task/bug/spike → subtask): a subtask's
 * parent is a task, anything else's parent is an epic. Jira hands us the
 * parent's own type and we prefer it; Switchyard's inline parent has none.
 */
function parentIsEpic(t: Ticket, loaded: Map<string, Ticket>): boolean {
  const p = t.parent;
  if (!p) return false;
  const known = loaded.get(p.key);
  if (known) return isEpic(known);
  if (p.type) return isEpic(p);
  return !SUBTASK.test(t.type?.toLowerCase() ?? "");
}

/**
 * Group tickets by repo for the sidebar, nesting each repo's tickets under
 * their epic (DRY-13).
 *
 * Takes the filtered set AND the full one because the two answer different
 * questions: `all` establishes which keys are epics and how many children they
 * really have, `shown` decides what renders. Without that split, searching for
 * a child would strand it — its epic wouldn't match, so the row it belongs
 * under would vanish along with the hierarchy.
 *
 * Nesting is deliberately confined to a single repo group. A child whose epic
 * groups elsewhere (Jira derives the bucket per-component, so this is real)
 * stays a row in its OWN group and wears a chip naming the parent instead:
 * `repo` is what resolves to a working directory, so quietly relocating a
 * ticket into another repo's group would misrepresent where its agent runs.
 */
export function groupTickets(shown: Ticket[], all: Ticket[]): RepoGroup[] {
  const loaded = new Map(all.map((t) => [t.key, t]));
  const visible = new Set(shown.map((t) => t.key));
  const groups = new Map<string, RepoGroup>();
  const nodes = new Map<string, EpicNode>(); // keyed by epicNodeId

  const group = (repo: string): RepoGroup => {
    let g = groups.get(repo);
    if (!g) groups.set(repo, (g = { repo, epics: [], loose: [], count: 0 }));
    return g;
  };
  const node = (repo: string, key: string, title: string, ticket?: Ticket): EpicNode => {
    const id = epicNodeId(repo, key);
    let n = nodes.get(id);
    if (!n) {
      nodes.set(id, (n = { key, title, ticket, children: [], shown: [], self: false }));
      group(repo).epics.push(n);
    }
    // A child may have created the node before we reached the epic itself.
    if (ticket && !n.ticket) {
      n.ticket = ticket;
      n.title = ticket.title;
    }
    return n;
  };

  // Pass over the FULL set so epics and child counts are established even when
  // the filter would have hidden them. Repo order follows first appearance.
  for (const t of all) {
    if (isEpic(t)) {
      node(t.repo, t.key, t.title, t).self = visible.has(t.key);
      continue;
    }
    const p = t.parent;
    const sameGroup = p && (loaded.get(p.key)?.repo ?? t.repo) === t.repo;
    if (p && sameGroup && parentIsEpic(t, loaded)) {
      const n = node(t.repo, p.key, p.title || p.key, loaded.get(p.key));
      n.children.push(t);
      if (visible.has(t.key)) n.shown.push(t);
    } else if (visible.has(t.key)) {
      group(t.repo).loose.push(t);
    } else {
      group(t.repo); // keep the repo's slot; it may still hold visible rows
    }
  }

  // Drop what the filter emptied: epics with no surviving row, then groups with
  // nothing left at all.
  const out: RepoGroup[] = [];
  for (const g of groups.values()) {
    g.epics = g.epics.filter((n) => n.self || n.shown.length > 0);
    g.count = g.loose.length + g.epics.reduce((n, e) => n + (e.self ? 1 : 0) + e.shown.length, 0);
    if (g.count) out.push(g);
  }
  return out;
}

/** Ordered done → in-flight → not-started, so the bar reads left-to-right as progress. */
export const ROLLUP_ORDER: TicketCategory[] = [
  "done",
  "review",
  "in_progress",
  "blocked",
  "planning",
  "backlog",
];

/** Fallback names for the tooltip when counts come from the tracker as bare categories. */
const CATEGORY_LABEL: Record<TicketCategory, string> = {
  done: "Done",
  review: "In Review",
  in_progress: "In Progress",
  blocked: "Blocked",
  planning: "Planning",
  backlog: "Backlog",
};

export interface Rollup {
  segments: { category: TicketCategory; label: string; n: number }[];
  total: number;
  done: number;
  /**
   * True when the counts came from the tracker and cover every child. False
   * when they're just the children this pull loaded — which the sidebar must
   * not present as a completion ratio, since `open=true` excludes done tickets
   * and every epic would read 0-of-N.
   */
  authoritative: boolean;
  hint: string;
}

/**
 * Status breakdown for an epic's row. Prefers the tracker's own counts over
 * every child (DRY-13) and falls back to counting the loaded ones, so a
 * provider that can't answer still gets a bar rather than an empty row.
 */
export function epicRollup(node: EpicNode): Rollup {
  const stats = node.ticket?.childStats;
  const counts = new Map<TicketCategory, { label: string; n: number }>();
  if (stats) {
    for (const [c, n] of Object.entries(stats.byCategory)) {
      if (n) counts.set(c as TicketCategory, { label: CATEGORY_LABEL[c as TicketCategory], n });
    }
  } else {
    for (const c of node.children) {
      const seen = counts.get(c.status.category);
      // Label off the tickets themselves here: providers pass through the
      // tracker's own workflow name ("In Review", "Doing"), and the tooltip
      // should say what the tracker says.
      if (seen) seen.n++;
      else counts.set(c.status.category, { label: c.status.label, n: 1 });
    }
  }
  const segments = ROLLUP_ORDER.filter((c) => counts.has(c)).map((c) => ({
    category: c,
    ...counts.get(c)!,
  }));
  const total = stats ? stats.total : node.children.length;
  const parts = segments.map((s) => `${s.n} ${s.label}`).join(" · ");
  return {
    segments,
    total,
    done: counts.get("done")?.n ?? 0,
    authoritative: !!stats,
    hint: stats
      ? `${parts || "no children"} — all ${total} child ticket${total === 1 ? "" : "s"}`
      : `${parts} — of tickets currently loaded`,
  };
}
