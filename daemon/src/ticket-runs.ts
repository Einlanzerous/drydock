// What a start token may do (DRY-139): start one run on one ticket, and ask how
// that went. DRY-111's plan, revision 5, is the design.
//
// Its holder chooses a ticket and a run id and nothing else. The repo, branch,
// prompt, command, owner and permission mode all come from this host.
//
// The promise everything here serves: a run id is written to disk before any
// other work, and a start is reported `refused` only once nothing from it is
// running. So a repeated, lost or interrupted request never puts two agents on
// one ticket.
//
// As in reader.ts there is no `Identity` here.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { expandAgentPrompt } from "./agent-prompt.js";
import { readBody } from "./answers.js";
import type { AccessTokens, Starter } from "./auth/access-tokens.js";
import type { RefusalLog } from "./auth/refusal-log.js";
import { mentionsAccessToken } from "./auth/access-token-file.js";
import { CONFIG } from "./config.js";
import { describe, log } from "./log.js";
import type { SessionManager } from "./manager.js";
import { resolveRepoCwd } from "./repos.js";
import { RecordStore } from "./run-records.js";
import type { PtySession, SpawnOptions } from "./session.js";
import { hostMetas, listMeta, sessionsDir, writeMeta } from "./sessions-dir.js";
import { confirmedStop, liveSessions } from "./supervisor/stop.js";
import { type HookKind, RunEndings, type RunProgress } from "./ticket-run-endings.js";
import type { SessionMeta } from "./supervisor/wire.js";
import {
  addStillRunning,
  addWorktree,
  canMoveForward,
  existingWorktree,
  fetchDefaultHead,
  hasOrigin,
  isCheckout,
  moveForward,
  removeUnfinished,
} from "./ticket-worktree.js";
import { TrackerHttpError, type TicketDetail, type TrackerProvider } from "./tracker/types.js";
import { planWorktree } from "./worktree.js";

/** A start still under way by then is answered 202 and carries on. */
const ANSWER_AFTER_MS = 12 * 1000;
/** `not_after` may be this far ahead, so no copy of a request outlives a record. */
const NOT_AFTER_MAX_AHEAD_MS = 60 * 60 * 1000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const WATCH_MS = 100;
const SWEEP_MS = 5 * 1000;
const RETENTION_EVERY_MS = 10 * 60 * 1000;
/** For a killed session to report its own exit, before its processes are hunted. */
const EXIT_WAIT_MS = 3 * 1000;
const GIT_WAIT_MS = 5 * 60 * 1000;

/** The one permission mode a start uses (DRY-96's second ruling). */
const MODE = "auto";

const FIELDS = new Set(["ticket", "run_id", "not_after"]);
const TICKET_KEY = /^[A-Z][A-Z0-9]{0,31}-[1-9]\d{0,9}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|\+00:00)$/;
/** One folder name: a project's repo comes from a setting people can edit. */
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

const ONLY = "this token can only start a ticket's run";

export interface RunRecord extends RunProgress {
  run_id: string;
  /** As the request named it, which a repeat is compared with. */
  ticket: string;
  /** As the tracker returns it, once read. */
  key?: string;
  not_after: string;
  created_at: number;
  /** `refused` means nothing from this start is running. */
  state: "starting" | "started" | "refused";
  /** Chosen before anything else, so that whatever was launched can be found. */
  session_id: string;
  /** The name the token was issued under. */
  consumer: string;
  branch?: string;
  code?: string;
  reason?: string;
  /** A worktree this start set out to make; `complete` once git finished it. */
  worktree?: { repo: string; path: string; complete: boolean };
}

/** A record this process is still working on. */
interface Run {
  record: RunRecord;
  /** The agent is being stopped. Its hooks are held on this, and no take-over. */
  stopping?: Promise<boolean>;
  /** A stop that could not be confirmed, to try again. */
  stuck?: { code: string; reason: string };
  /** From a previous daemon's index, to hand back to the manager once stopped. */
  meta?: SessionMeta;
}

/** A start that does not happen, in words that are safe to give the caller. */
class Refusal extends Error {
  constructor(
    readonly code: string,
    reason: string,
  ) {
    super(reason);
  }
}

interface Owner {
  owner: string;
  ownerName: string;
}

/** What the checks have found so far; a preview reports it even when one fails. */
interface Facts {
  ticket?: TicketDetail;
  repoName?: string;
  repo?: string;
  branch?: string;
  worktree?: string;
  worktreeExists?: boolean;
  owner?: Owner;
}

type Send = (res: http.ServerResponse, status: number, body: unknown) => void;

export interface TicketRunsDeps {
  manager: SessionManager;
  tracker: TrackerProvider;
  tokens: AccessTokens;
  send: Send;
  /** The owner without accounts, or the account named `name` with them. */
  accountByName: (name: string) => Promise<{ id: string; name: string } | undefined>;
}

const host = (): string => (os.hostname().trim() || "unknown").slice(0, 200);
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const under = (child: string | undefined, parent: string): boolean => {
  if (!child) return false;
  const rel = path.relative(real(parent), real(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
const sameKey = (a: string | undefined, b: string): boolean => a?.toUpperCase() === b;

export class TicketRuns {
  private readonly records = new RecordStore<RunRecord>(() => path.join(sessionsDir(), "ticket-runs"));
  /** By run id, until the record is settled. */
  private readonly runs = new Map<string, Run>();
  /** Settled records the disk would not take; they win over what it has. */
  private readonly unsaved = new Map<string, RunRecord>();
  /** Places under the run limit: run id → session id. Pruned when counted. */
  private readonly places = new Map<string, string>();
  /** The end of each ticket's queue: its starts happen one at a time. */
  private readonly queues = new Map<string, Promise<void>>();
  private retainedAt = 0;
  /** What happens to a run after `started` (DRY-140). */
  private readonly endings: RunEndings;
  /** The session index as `load` found it. */
  private booted = new Map<string, SessionMeta>();

  constructor(private readonly deps: TicketRunsDeps) {
    this.endings = new RunEndings({
      manager: deps.manager,
      tracker: deps.tracker,
      save: (record) => this.save(record),
    });
  }

  /** Any change of any session, its ending included. */
  sessionChanged(session: PtySession): void {
    this.endings.sessionChanged(session);
  }

  /** Is this the session of a run a start token began? */
  follows(sessionId: string): boolean {
    return Boolean(this.runFor(sessionId)) || this.endings.follows(sessionId);
  }

  /** A run ending still on its way, which the session's `done` waits for. */
  endOwed(sessionId: string): Promise<void> | undefined {
    return this.endings.endOwed(sessionId);
  }

  // --- the routes -----------------------------------------------------------

  /** Answers the request in full, whatever it asks for. */
  route(caller: Starter, req: http.IncomingMessage, res: http.ServerResponse, url: URL, refusals: RefusalLog): void {
    const { pathname } = url;
    const note = (status: number, why?: string): void =>
      refusals.note(caller, req.method, pathname, status, why);
    const failed = (err: unknown): void => {
      log.error("a ticket-run request failed", { consumer: caller.consumer, ...describe(err) });
      if (!res.headersSent) this.deps.send(res, 500, { error: "could not answer" });
    };
    const one = pathname.match(/^\/api\/ticket-runs\/([^/]+)$/);

    if (pathname === "/api/ticket-runs" && req.method === "POST") {
      void readBody(req)
        .then(async (body) => {
          if (body === null) return;
          // Again, after a body the caller could hold half-sent for any length.
          this.deps.tokens.refresh();
          if (!this.deps.tokens.stillLive(caller)) {
            note(401, "token revoked or expired");
            return this.deps.send(res, 401, { error: "this access token is not valid here" });
          }
          if ("tooLarge" in body) {
            note(413, "body too large");
            return this.deps.send(res, 413, { error: "body is too large" });
          }
          await this.post(caller, body.text, res, note);
        })
        .catch(failed);
      return;
    }
    if (pathname === "/api/ticket-runs/preview" && req.method === "GET") {
      const extra = [...url.searchParams.keys()].find((k) => k !== "ticket");
      const ticket = url.searchParams.get("ticket") ?? "";
      if (extra !== undefined || !TICKET_KEY.test(ticket)) {
        note(400, "bad query");
        return this.deps.send(res, 400, {
          error: extra === undefined ? "ticket must be a key such as DRY-111" : `unknown parameter ${JSON.stringify(extra.slice(0, 64))}`,
        });
      }
      void this.preview(ticket)
        .then((body) => this.deps.send(res, 200, body))
        .catch(failed);
      return;
    }
    if (one && one[1] !== "preview" && req.method === "GET") {
      try {
        return this.lookUp(one[1], res, note);
      } catch (err) {
        return failed(err);
      }
    }
    note(403);
    this.deps.send(res, 403, { error: ONLY });
  }

  private lookUp(id: string, res: http.ServerResponse, note: (status: number, why?: string) => void): void {
    if (!UUID.test(id)) {
      note(400, "bad run_id");
      return this.deps.send(res, 400, { error: "run_id must be a UUID" });
    }
    // Throws on a record that is there and unreadable: a 500, never a 404,
    // because a 404 says the run was never accepted and frees the ticket.
    const record = this.read(id.toLowerCase());
    if (!record) return this.deps.send(res, 404, { error: "no such run" });
    this.deps.send(res, 200, this.view(record));
  }

  private async post(
    caller: Starter,
    text: string,
    res: http.ServerResponse,
    note: (status: number, why?: string) => void,
  ): Promise<void> {
    const bad = (error: string, why: string): void => {
      note(400, why);
      this.deps.send(res, 400, { error });
    };
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // Not the parser's own message, which quotes the text it choked on.
      return bad("invalid JSON body", "invalid JSON");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return bad("body must be a JSON object", "not an object");
    }
    const unknown = Object.keys(body).find((k) => !FIELDS.has(k));
    if (unknown !== undefined) {
      return bad(`unknown field ${JSON.stringify(unknown.slice(0, 64))}`, "unknown field");
    }
    const { ticket, run_id, not_after } = body as Record<string, unknown>;
    if (typeof ticket !== "string" || !TICKET_KEY.test(ticket)) {
      return bad("ticket must be a key such as DRY-111", "bad ticket");
    }
    if (typeof run_id !== "string" || !UUID.test(run_id)) return bad("run_id must be a UUID", "bad run_id");
    const until = typeof not_after === "string" && UTC_TIME.test(not_after) ? Date.parse(not_after) : NaN;
    // Read back, because Date.parse rolls 30 February into March.
    if (!Number.isFinite(until) || new Date(until).toISOString().slice(0, 19) !== (not_after as string).slice(0, 19)) {
      return bad("not_after must be an RFC 3339 time in UTC", "bad not_after");
    }
    const id = run_id.toLowerCase();

    // From here to the record being on disk, nothing is awaited.
    const known = this.read(id);
    if (known) return this.repeat(known, ticket, res, note);
    const now = Date.now();
    if (now > until) {
      note(422, "too_late");
      return this.deps.send(res, 422, {
        state: "refused",
        code: "too_late",
        reason: "not_after has passed, so this run was never accepted",
      });
    }
    if (until - now > NOT_AFTER_MAX_AHEAD_MS) return bad("not_after is more than an hour ahead", "not_after too far ahead");

    const record: RunRecord = {
      run_id: id,
      ticket,
      not_after: not_after as string,
      created_at: now,
      state: "starting",
      session_id: randomUUID(),
      consumer: caller.consumer,
    };
    try {
      if (!this.records.create(id, record)) return this.repeat(this.records.read(id)!, ticket, res, note);
    } catch (err) {
      log.error("could not write a run record — nothing accepted", { run: id, ticket, err: String(err) });
      return this.deps.send(res, 503, { error: "the run could not be recorded; nothing was started" });
    }
    log.info("ticket run accepted", { run: id, ticket, consumer: caller.consumer });
    const run: Run = { record };
    this.runs.set(id, run);
    // Its own promise: a caller that goes away doesn't stop a start.
    const done = this.queue(ticket, () => this.perform(run));
    await Promise.race([done, wait(ANSWER_AFTER_MS)]);
    this.reply(res, run.record, false);
  }

  private repeat(
    record: RunRecord,
    ticket: string,
    res: http.ServerResponse,
    note: (status: number, why?: string) => void,
  ): void {
    if (record.ticket !== ticket) {
      note(409, "run_id belongs to another ticket");
      return this.deps.send(res, 409, { error: "this run_id belongs to another ticket" });
    }
    this.reply(res, record, true);
  }

  private view(record: RunRecord): Record<string, unknown> {
    if (record.state === "starting") return { state: "starting" };
    if (record.state === "refused") return { state: "refused", code: record.code, reason: record.reason };
    return { state: "started", session_id: record.session_id, host: host(), branch: record.branch };
  }

  /** A refusal is never 408 or 429, which Switchyard reads as no answer. */
  private reply(res: http.ServerResponse, record: RunRecord, repeat: boolean): void {
    const status = record.state === "starting" ? 202 : record.state === "refused" ? 422 : repeat ? 200 : 201;
    this.deps.send(res, status, this.view(record));
  }

  async preview(key: string): Promise<Record<string, unknown>> {
    const facts: Facts = {};
    let refusal: { code: string; reason: string } | null = null;
    try {
      if (this.full()) throw this.limitRefusal();
      await this.check(key, facts);
      this.checkCompany(facts.ticket!.key, facts.worktree!);
      if (facts.worktreeExists) await this.checkExisting(facts);
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      refusal = { code: err.code, reason: err.message };
    }
    return {
      host: host(),
      repo: facts.repoName ?? null,
      branch: facts.branch ?? null,
      worktree_exists: facts.worktreeExists ?? false,
      permission_mode: MODE,
      refusal,
    };
  }

  // --- what a start does ----------------------------------------------------

  private async perform(run: Run): Promise<void> {
    const { record } = run;
    let spawned = false;
    try {
      // Counted and taken in one step, across all tickets.
      if (this.full()) throw this.limitRefusal();
      this.places.set(record.run_id, record.session_id);

      const facts: Facts = {};
      await this.check(record.ticket, facts, record.run_id);
      const ticket = facts.ticket!;
      const repo = facts.repo!;
      const wtPath = facts.worktree!;
      const branch = facts.branch!;
      record.key = ticket.key;
      record.branch = branch;
      this.checkCompany(ticket.key, wtPath, record.session_id);
      // Refused before the fetch where it can be.
      if (facts.worktreeExists) await this.checkExisting(facts);

      let commit: string;
      try {
        commit = await fetchDefaultHead(repo);
      } catch (err) {
        log.warn("ticket run: fetch failed", { run: record.run_id, repo, err: String(err) });
        throw new Refusal("fetch_failed", "could not fetch the default branch from origin; see the daemon log");
      }
      await this.prepareWorktree(run, facts, commit);

      const template = CONFIG.desk.agentPrompts[ticket.reviewMode!];
      const opts: SpawnOptions = {
        command: "claude",
        args: [],
        cwd: wtPath,
        worktree: wtPath,
        branch,
        ticket: ticket.key,
        repo: facts.repoName,
        title: ticket.key,
        autonomous: true,
        origin: "agent",
        permissionMode: MODE,
        input: expandAgentPrompt(template, { key: ticket.key, repo: ticket.repo ?? "" }),
        ...facts.owner!,
        // Shared where there are accounts: an answer token can't answer a
        // private run's gate.
        visibility: CONFIG.auth.mode === "multi" ? "public" : "private",
      };
      // The last look, in the same step as the spawn: somebody may have started
      // this ticket at the desk during the fetch.
      this.checkCompany(ticket.key, wtPath, record.session_id);
      spawned = true;
      await this.deps.manager.create(opts, record.session_id);
      await this.watch(run);
    } catch (err) {
      const refusal =
        err instanceof Refusal
          ? err
          : spawned
            ? new Refusal("spawn_failed", "the agent could not be started; see the daemon log")
            : new Refusal("internal", "the start failed; see the daemon log");
      if (!(err instanceof Refusal)) {
        log.error("ticket run failed", { run: record.run_id, ticket: record.ticket, ...describe(err) });
      }
      if (record.state !== "starting") return;
      if (spawned) await this.stop(run, refusal.code, refusal.message);
      else this.refuse(run, refusal.code, refusal.message);
    }
  }

  /** Read the ticket, check the claim, find the repo. Writes and fetches nothing. */
  private async check(key: string, facts: Facts, runId?: string): Promise<void> {
    if (process.platform !== "linux") {
      // A refused start has to be able to prove nothing is left, from /proc.
      throw new Refusal("unsupported_host", "this host cannot confirm that an agent has stopped");
    }
    facts.owner = await this.owner();
    const { tracker } = this.deps;
    let ticket: TicketDetail;
    try {
      ticket = await tracker.getTicket(key);
    } catch (err) {
      if (err instanceof TrackerHttpError && err.status === 404) {
        throw new Refusal("ticket_not_found", "the tracker has no such ticket");
      }
      log.warn("ticket run: the tracker did not answer", { ticket: key, err: String(err) });
      throw new Refusal("tracker_unavailable", "the tracker did not answer");
    }
    // It goes into a branch name and a path.
    if (!TICKET_KEY.test(ticket.key)) throw new Refusal("ticket_not_found", "the tracker has no such ticket");
    facts.ticket = ticket;
    if (ticket.status.category === "done") throw new Refusal("ticket_closed", "the ticket is closed");
    if (ticket.reviewMode !== "evidence" && ticket.reviewMode !== "decision" && ticket.reviewMode !== "full") {
      throw new Refusal("no_review_mode", "the ticket has no review mode");
    }
    // The preview has no run to ask about.
    if (runId !== undefined) await this.checkClaim(ticket.key, runId);

    const name = ticket.repo;
    facts.repoName = name;
    if (!PLAIN_NAME.test(name) || name.includes("..")) {
      throw new Refusal("bad_repo_name", "the ticket's repo name is not one folder name");
    }
    const found = resolveRepoCwd(name);
    if (!found.matched) throw new Refusal("unknown_repo", "this host has no folder for the ticket's repo");
    if (!(await isCheckout(found.cwd))) throw new Refusal("not_a_checkout", "the repo folder is not a git checkout");
    facts.repo = found.cwd;
    if (!CONFIG.worktrees.enabled) throw new Refusal("worktrees_off", "worktrees are switched off on this host");
    const plan = planWorktree(found.cwd, ticket.key);
    if (!plan) throw new Refusal("not_a_checkout", "the repo folder is not a git checkout");
    facts.branch = plan.branch;
    facts.worktree = plan.path;
    if (this.unfinished(plan.path)) {
      throw new Refusal("worktree_failed", "an unfinished worktree is still at the ticket's path");
    }
    if (!(await hasOrigin(found.cwd))) throw new Refusal("no_origin", "the repo has no origin to fetch from");
    facts.worktreeExists = (await existingWorktree(found.cwd, plan.path, plan.branch)).kind !== "none";
  }

  private async owner(): Promise<Owner> {
    if (CONFIG.auth.mode !== "multi") return { owner: CONFIG.state.owner, ownerName: CONFIG.auth.user };
    const name = CONFIG.ticketRuns.owner;
    let account;
    try {
      account = name ? await this.deps.accountByName(name) : undefined;
    } catch (err) {
      log.warn("ticket run: accounts are unreachable", { err: String(err) });
      throw new Refusal("accounts_unavailable", "the accounts store is unreachable");
    }
    if (!account) {
      throw new Refusal("no_owner", "DRYDOCK_TICKET_RUN_OWNER does not name an account on this host");
    }
    return { owner: account.id, ownerName: account.name };
  }

  private async checkClaim(key: string, runId: string): Promise<void> {
    const { tracker } = this.deps;
    if (!tracker.claim) {
      throw new Refusal("claim_unsupported", "this host's tracker cannot say whether a run is claimed");
    }
    let claim;
    try {
      claim = await tracker.claim(key, runId);
    } catch (err) {
      log.warn("ticket run: could not check the claim", { run: runId, ticket: key, err: String(err) });
      throw new Refusal("tracker_unavailable", "the tracker did not answer when asked about the run");
    }
    if (!claim.claimed) throw new Refusal("run_not_claimed", claim.why);
  }

  private async checkExisting(facts: Facts): Promise<void> {
    const at = await existingWorktree(facts.repo!, facts.worktree!, facts.branch!);
    if (at.kind === "other-branch") {
      throw new Refusal("worktree_other_branch", `the ticket's worktree has ${at.head} checked out`);
    }
    if (at.kind === "not-a-worktree") {
      throw new Refusal("worktree_failed", "something other than the ticket's worktree is at its path");
    }
  }

  /**
   * Refuse if somebody is already working on this. SYNCHRONOUS, so a caller can
   * act on the answer before anything else runs.
   *
   * Live means processes exist, which covers a supervisor whose socket answers.
   * Files a dead daemon left behind don't count, or they would block the ticket
   * until that daemon ran again.
   */
  private checkCompany(key: string, wtPath: string, own?: string): void {
    const concerns = (ticket?: string, cwd?: string, worktree?: string): boolean =>
      sameKey(ticket, key) || under(cwd, wtPath) || under(worktree, wtPath);
    const busy = (): Refusal => new Refusal("session_live", "a session is already working on this ticket");
    const { manager } = this.deps;
    for (const s of manager.list()) {
      if (s.id !== own && s.running && concerns(s.ticket, s.cwd, s.worktree)) throw busy();
    }
    for (const [id, opts] of manager.pendingSpawns()) {
      if (id !== own && concerns(opts.ticket, opts.cwd, opts.worktree)) throw busy();
    }
    // Every daemon on this host, ours included: an adopted-later or unreachable
    // session is on file and in no registry.
    const filed = new Set<string>();
    for (const meta of hostMetas()) {
      if (typeof meta.id !== "string" || meta.id === own) continue;
      if (concerns(meta.ticket, meta.cwd, meta.worktree)) filed.add(meta.id);
    }
    if (filed.size === 0) return;
    const live = liveSessions(filed);
    if (!live || live.size > 0) throw busy();
    log.info("ignoring session files with nothing running behind them", {
      ticket: key,
      ids: [...filed].join(","),
    });
  }

  private async prepareWorktree(run: Run, facts: Facts, commit: string): Promise<void> {
    const { record } = run;
    const repo = facts.repo!;
    const wtPath = facts.worktree!;
    const branch = facts.branch!;
    const failed = (): Refusal => new Refusal("worktree_failed", "could not make the worktree; see the daemon log");
    await this.checkExisting(facts);
    if ((await existingWorktree(repo, wtPath, branch)).kind === "none") {
      // Written before git starts, so a restart knows the folder is unfinished
      // and a spawn from the desk knows not to move into it.
      record.worktree = { repo, path: wtPath, complete: false };
      this.records.write(record.run_id, record);
      try {
        await addWorktree(repo, wtPath, branch, commit);
      } catch (err) {
        log.warn("ticket run: git worktree add failed", { run: record.run_id, err: String(err) });
        this.cleanWorktree(record);
        throw failed();
      }
      record.worktree.complete = true;
      this.records.write(record.run_id, record);
    }
    if (await canMoveForward(wtPath, commit)) {
      this.checkCompany(facts.ticket!.key, wtPath, record.session_id);
      moveForward(wtPath, commit);
    }
  }

  // --- the agent, until it has its prompt -----------------------------------

  /** Until the record is settled, or the stop that settles it has been tried. */
  private async watch(run: Run): Promise<void> {
    const { record } = run;
    while (record.state === "starting") {
      if (run.stopping) return void (await run.stopping);
      const session = this.deps.manager.get(record.session_id);
      if (!session) {
        return void (await this.stop(run, "stopped", "the session was stopped before the agent had its prompt"));
      }
      if (!session.running) {
        const [code, reason] =
          session.ending().endReason === "stopped"
            ? ["stopped", "the session was stopped before the agent had its prompt"]
            : ["agent_exited", this.exitReason(session)];
        return void (await this.stop(run, code, reason));
      }
      const typed = session.promptSubmittedAt;
      if (typed !== undefined && Date.now() - typed > CONFIG.ticketRuns.confirmMs) {
        return void (await this.stop(run, "no_prompt", "the agent never showed that it got its prompt"));
      }
      await wait(WATCH_MS);
    }
  }

  private exitReason(session: PtySession): string {
    const last = session.lastOutputLine();
    const shown = last && !mentionsAccessToken(last) ? `: ${last}` : "";
    return `the agent exited before it had its prompt${shown}`;
  }

  /**
   * A hook from a session of a ticket run. A promise means "don't answer yet":
   * the CLI is being stopped or closed, and the answer is a refusal for a hook
   * that can give one.
   */
  signal(session: PtySession, body: unknown, kind: HookKind = "tool"): Promise<boolean> | undefined {
    // A late hook changes nothing about a session already being closed.
    if (this.endings.isClosing(session.id)) return Promise.resolve(true);
    const held = this.starting(session, body);
    if (!held) this.endings.heard(session.id, kind, body);
    return held;
  }

  private starting(session: PtySession, body: unknown): Promise<boolean> | undefined {
    const run = this.runFor(session.id);
    if (!run) return undefined;
    if (run.stopping) return run.stopping;
    // A stop that failed is to be tried again; its agent does nothing meanwhile.
    if (run.stuck) return Promise.resolve(false);
    if (run.record.state !== "starting") return undefined;
    const { permission_mode: mode, agent_id } = (body ?? {}) as { permission_mode?: unknown; agent_id?: unknown };
    // A subagent has a mode of its own, and one without a mode tells us nothing.
    if (agent_id !== undefined || typeof mode !== "string") return undefined;
    if (mode !== MODE) {
      // The CLI starts in `manual` without a word when it can't run in `auto`,
      // and reports that here before the agent has done anything.
      return this.stop(run, "auto_unavailable", `the CLI cannot run in ${MODE} mode here`);
    }
    this.started(run);
    return undefined;
  }

  /** Why nobody may take this session over, if it is on its way out. */
  goingWhy(sessionId: string): string | undefined {
    const run = this.runFor(sessionId);
    if (run && (run.stopping || run.stuck)) return "this run failed to start and is being stopped";
    if (this.endings.isClosing(sessionId)) return "this run has handed back and its session is being closed";
    return undefined;
  }

  /** A person has it now, so the start is over and its place is free. */
  takenOver(sessionId: string): void {
    const run = this.runFor(sessionId);
    if (run && run.record.state === "starting") this.started(run);
    for (const [id, held] of this.places) if (held === sessionId) this.places.delete(id);
    this.endings.takenOver(sessionId);
  }

  private runFor(sessionId: string): Run | undefined {
    for (const run of this.runs.values()) if (run.record.session_id === sessionId) return run;
    return undefined;
  }

  private started(run: Run): void {
    run.record.state = "started";
    this.settled(run);
  }

  private refuse(run: Run, code: string, reason: string): void {
    Object.assign(run.record, { state: "refused", code, reason });
    this.places.delete(run.record.run_id);
    this.settled(run);
  }

  private settled(run: Run): void {
    const { record } = run;
    this.save(record);
    this.runs.delete(record.run_id);
    this.endings.follow(record);
    log.info("ticket run settled", {
      run: record.run_id,
      ticket: record.key ?? record.ticket,
      consumer: record.consumer,
      state: record.state,
      code: record.code,
      session: record.state === "started" ? record.session_id : undefined,
      tookMs: Date.now() - record.created_at,
    });
  }

  private save(record: RunRecord): boolean {
    try {
      this.records.write(record.run_id, record);
      this.unsaved.delete(record.run_id);
      return true;
    } catch (err) {
      this.unsaved.set(record.run_id, record);
      log.error("could not write a run record — will try again", { run: record.run_id, err: String(err) });
      return false;
    }
  }

  private read(id: string): RunRecord | undefined {
    return this.runs.get(id)?.record ?? this.unsaved.get(id) ?? this.records.read(id);
  }

  /**
   * Stop the agent, and only once nothing of it is running call the start
   * refused (DRY-127). False, and still `starting`, when that can't be shown.
   */
  private stop(run: Run, code: string, reason: string): Promise<boolean> {
    if (run.stopping) return run.stopping;
    const id = run.record.session_id;
    const attempt = async (): Promise<boolean> => {
      // Its own exit first, which keeps the session's ordinary ending.
      const session = this.deps.manager.get(id);
      if (session?.running) session.kill();
      const deadline = Date.now() + EXIT_WAIT_MS;
      while (this.deps.manager.get(id)?.running && Date.now() < deadline) await wait(WATCH_MS);
      const stopped = await confirmedStop(id);
      if (!stopped.gone) {
        log.error("could not stop the agent of a failed start — will keep trying", {
          run: run.record.run_id,
          session: id,
          pid: stopped.survivors.join(",") || undefined,
          detail: stopped.detail,
        });
        return false;
      }
      log.info("stopped the agent of a failed or interrupted start", {
        run: run.record.run_id,
        session: id,
        signalled: stopped.signalled.join(",") || undefined,
      });
      this.cleanWorktree(run.record);
      if (run.meta) await this.deps.manager.reclaimOne(run.meta);
      this.refuse(run, code, reason);
      return true;
    };
    run.stuck = undefined;
    run.stopping = attempt()
      .catch((err: unknown) => {
        log.error("stopping the agent of a failed start threw", { session: id, ...describe(err) });
        return false;
      })
      .then((gone) => {
        if (!gone) {
          run.stuck = { code, reason };
          run.stopping = undefined;
        }
        return gone;
      });
    return run.stopping;
  }

  // --- unfinished worktrees -------------------------------------------------

  /** Records whose worktree git never finished making. */
  private unfinishedRecords(): RunRecord[] {
    const found: RunRecord[] = [];
    for (const id of this.ids()) {
      try {
        const record = this.read(id);
        if (record?.worktree && !record.worktree.complete) found.push(record);
      } catch {
        /* an unreadable record names no folder */
      }
    }
    return found;
  }

  /** Is this inside a worktree nobody may move into or reap? */
  unfinished(dir: string | undefined): boolean {
    return dir !== undefined && this.unfinishedRecords().some((r) => under(dir, r.worktree!.path));
  }

  /**
   * Remove the folder of an unfinished worktree. SYNCHRONOUS from the company
   * check to the removal, so nothing can move in between. No-op otherwise.
   */
  private cleanWorktree(record: RunRecord): void {
    const wt = record.worktree;
    if (!wt || wt.complete || addStillRunning(wt.path)) return;
    try {
      this.checkCompany(record.key ?? record.ticket, wt.path, record.session_id);
      removeUnfinished(wt.repo, wt.path);
      record.worktree = undefined;
      this.save(record);
    } catch (err) {
      // The mark stays, so nothing reuses the folder; the sweep tries again.
      log.warn("could not remove an unfinished worktree", { run: record.run_id, worktree: wt.path, err: String(err) });
    }
  }

  // --- the limit and the queue ----------------------------------------------

  private full(): boolean {
    for (const [runId, sessionId] of this.places) {
      if (this.runs.has(runId)) continue;
      const session = this.deps.manager.get(sessionId);
      if (!session?.running || !session.isAutonomous) this.places.delete(runId);
    }
    // A handed-back run keeps its entry: it counts again if it resumes (DRY-140).
    let going = 0;
    for (const runId of this.places.keys()) if (!this.endings.handedBack(runId)) going++;
    return CONFIG.ticketRuns.max > 0 && going >= CONFIG.ticketRuns.max;
  }

  private limitRefusal(): Refusal {
    return new Refusal("run_limit", `this host already has ${CONFIG.ticketRuns.max} ticket runs going`);
  }

  private queue(ticket: string, job: () => Promise<void>): Promise<void> {
    const next = (this.queues.get(ticket) ?? Promise.resolve())
      .then(job)
      .catch((err: unknown) => log.error("ticket run threw", { ticket, ...describe(err) }));
    this.queues.set(ticket, next);
    void next.then(() => {
      if (this.queues.get(ticket) === next) this.queues.delete(ticket);
    });
    return next;
  }

  // --- restart and housekeeping ---------------------------------------------

  private ids(): string[] {
    try {
      return this.records.ids();
    } catch (err) {
      log.error("could not list the run records", { err: String(err) });
      return [];
    }
  }

  /**
   * Read the records, before the manager looks at its sessions. Returns the ids
   * of sessions whose start was interrupted, which it must leave alone: they are
   * stopped here, in the background, so that one that won't stop can't keep
   * the daemon and every other session from coming back.
   */
  load(): Set<string> {
    const held = new Set<string>();
    const metas = new Map(listMeta().map((meta) => [meta.id, meta]));
    this.booted = metas;
    for (const id of this.ids()) {
      let record: RunRecord | undefined;
      try {
        record = this.records.read(id);
      } catch (err) {
        log.error("unreadable run record — its look-up will answer 500", { run: id, err: String(err) });
        continue;
      }
      if (!record) continue;
      if (record.state === "started") this.places.set(id, record.session_id);
      // Before the manager looks: it reports endings the followed runs need.
      if (record.state !== "starting") {
        this.endings.follow(record);
        continue;
      }
      const meta = metas.get(record.session_id);
      // Somebody took it over, and the daemon died before noting it.
      if (meta && meta.autonomous === false) {
        record.state = "started";
        record.taken_over = true;
        this.save(record);
        this.endings.follow(record);
        continue;
      }
      held.add(record.session_id);
      this.places.set(id, record.session_id);
      this.runs.set(id, { record, meta });
    }
    return held;
  }

  /** Settle what `load` found, and start the housekeeping. Waits for nothing. */
  resume(): void {
    for (const run of this.runs.values()) {
      void this.queue(run.record.ticket, () => this.interrupted(run));
    }
    this.endings.resume(this.booted);
    setInterval(() => this.sweep(), SWEEP_MS).unref?.();
    this.retain();
  }

  private async interrupted(run: Run): Promise<void> {
    const { record, meta } = run;
    log.warn("a ticket run's start was interrupted — stopping what it left", {
      run: record.run_id,
      session: record.session_id,
    });
    // As a deliberate stop: its transcript is kept and no comment says it failed.
    if (meta && !meta.killedAt) {
      meta.killedAt = Date.now();
      try {
        writeMeta(meta);
      } catch (err) {
        log.warn("could not mark an interrupted session as stopped", { id: meta.id, err: String(err) });
      }
    }
    const wt = record.worktree;
    if (wt && !wt.complete) {
      const deadline = Date.now() + GIT_WAIT_MS;
      while (addStillRunning(wt.path) && Date.now() < deadline) await wait(WATCH_MS);
    }
    await this.stop(run, "daemon_restarted", "the daemon restarted while this run was starting");
  }

  private sweep(): void {
    for (const run of this.runs.values()) {
      if (run.stuck) void this.stop(run, run.stuck.code, run.stuck.reason);
    }
    for (const record of this.unsaved.values()) this.save(record);
    for (const record of this.unfinishedRecords()) {
      if (record.state === "refused") this.cleanWorktree(record);
    }
    if (Date.now() - this.retainedAt > RETENTION_EVERY_MS) this.retain();
  }

  /** Delete records a week old whose session is gone. */
  private retain(): void {
    this.retainedAt = Date.now();
    for (const id of this.ids()) {
      try {
        const record = this.records.read(id);
        if (!record || this.runs.has(id) || Date.now() - record.created_at < KEEP_MS) continue;
        if (this.deps.manager.get(record.session_id)?.running) continue;
        // Off Linux there is nothing to ask, and no start gets past `check`.
        const live = liveSessions(new Set([record.session_id]));
        if (process.platform === "linux" && (!live || live.size > 0)) continue;
        if (record.worktree && !record.worktree.complete) continue;
        // An ending still owed is retried for as long again after it was decided.
        const owed = record.state !== "starting" && !record.end_settled && record.code !== "run_not_claimed";
        if (owed && Date.now() - (record.outcome?.at ?? Date.now()) < KEEP_MS) continue;
        this.records.remove(id);
        this.endings.forget(id);
      } catch {
        /* an unreadable one is kept: it answers 500, which frees nothing */
      }
    }
  }
}
