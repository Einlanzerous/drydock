// What happens to a ticket run once it has started (DRY-140): telling the tracker
// which session it is, deciding how it ended, saying so exactly once, and closing
// a session that has handed back. DRY-111's plan, revision 5, is the design;
// ticket-runs.ts is everything up to `started`.
//
// The order everything here keeps: the run's record is written first, then the
// tracker is told or the session is touched. So a restart loses nothing and
// decides nothing twice.
//
// Nothing here is awaited by a route or by boot.
import * as os from "node:os";
import { mentionsAccessToken } from "./auth/access-token-file.js";
import { CONFIG } from "./config.js";
import { describe, log } from "./log.js";
import { hasListened, type SessionManager } from "./manager.js";
import type { PtySession } from "./session.js";
import { readExitRecord } from "./sessions-dir.js";
import { confirmedStop, supervisorPids } from "./supervisor/stop.js";
import type { SessionMeta } from "./supervisor/wire.js";
import { TrackerHttpError, type RunEnding, type TrackerProvider } from "./tracker/types.js";
import type { RunRecord } from "./ticket-runs.js";

/** What one hook says about the agent. */
export type HookKind = "prompt" | "tool" | "after" | "stop" | "error";

/** What a record holds about a run after `started`, and about a refused one. */
export interface RunProgress {
  /** The CLI's own session id, which is what the run's cost is found by. */
  usage_session_id?: string;
  /** What the tracker has been told of the session, or that it won't be told. */
  attached?: { usage?: string; refused?: true };
  /** A turn the agent ended that has not counted yet, or left something running. */
  turn?: { at: number; kind: "stop" | "error"; paused: boolean; error?: string };
  first_turn_at?: number;
  /** Set while the run is handed back; a resume or a reply clears it. */
  handed_back_at?: number;
  /** The daemon has decided to close the session, and nothing undoes that. */
  closing?: boolean;
  taken_over?: boolean;
  /** Set once, never changed: one ending per run. */
  outcome?: { result: RunEnding["outcome"]; reason?: string; at: number };
  /** The tracker has the ending, or will never take it. */
  end_settled?: "accepted" | "refused";
}

const TICK_MS = 250;
const REQUEST_TIMEOUT_MS = 5 * 1000;
/** For a killed session to report its own exit, before its processes are hunted. */
const EXIT_WAIT_MS = 3 * 1000;
const STOP_RETRY_MS = 5 * 1000;
const REASON_MAX = 2000;

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const host = (): string => (os.hostname().trim() || "unknown").slice(0, 200);

interface Followed {
  record: RunRecord;
  /** When this daemon began watching; silence before it is not known. */
  since: number;
  lastHookAt: number;
  /** When a gate was last seen open: waiting on one is not silence. */
  askedAt: number;
  /** Closing, and nothing of the session is left. */
  closed?: boolean;
  /** Loaded at boot and not in the registry after reconcile. */
  orphan?: boolean;
  /** Its previous daemon had already asked for it to stop. */
  killed?: boolean;
  sending?: boolean;
  retryAt: number;
  backoff: number;
  stopping?: boolean;
  stopRetryAt: number;
  logged: Set<string>;
  waiters: Array<() => void>;
}

export interface RunEndingsDeps {
  manager: SessionManager;
  tracker: TrackerProvider;
  /** To disk. False when it could not be written; it is kept and tried again. */
  save: (record: RunRecord) => boolean;
}

export class RunEndings {
  /** By run id. */
  private readonly followed = new Map<string, Followed>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly deps: RunEndingsDeps) {}

  /** A record that is `started` or `refused`, now or from before a restart. */
  follow(record: RunRecord): void {
    if (record.state === "starting" || this.followed.has(record.run_id)) return;
    // The tracker said this run was not ours to start: it is over, it has a
    // session elsewhere or it is for another ticket. Ending it would end that.
    if (record.state === "refused" && record.code === "run_not_claimed") return;
    const now = Date.now();
    this.followed.set(record.run_id, {
      record,
      since: now,
      lastHookAt: now,
      askedAt: 0,
      retryAt: 0,
      backoff: 0,
      stopRetryAt: 0,
      logged: new Set(),
      waiters: [],
    });
    if (record.state === "refused" && !record.outcome) {
      this.decide(record, "failed", `${record.code}: ${record.reason}`);
      this.deps.save(record);
    }
  }

  forget(runId: string): void {
    this.followed.delete(runId);
  }

  /**
   * Boot, after the manager has reconciled: a run whose session did not come
   * back has to be looked for. `metas` is the index as it was before that.
   */
  resume(metas: ReadonlyMap<string, SessionMeta>): void {
    for (const f of this.followed.values()) {
      const { record } = f;
      if (record.state !== "started") continue;
      const meta = metas.get(record.session_id);
      f.killed = Boolean(meta?.killedAt);
      if (meta && meta.autonomous === false) this.markTaken(f);
      if (!this.deps.manager.get(record.session_id)) f.orphan = true;
    }
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  // --- what the sessions say --------------------------------------------------

  /** A hook from a session of a run that has started. */
  heard(sessionId: string, kind: HookKind, body: unknown): void {
    const f = this.bySession(sessionId);
    if (!f || f.record.state !== "started") return;
    const { record } = f;
    const payload = (body ?? {}) as {
      session_id?: unknown;
      agent_id?: unknown;
      background_tasks?: unknown;
      session_crons?: unknown;
      error?: unknown;
      error_details?: unknown;
      last_assistant_message?: unknown;
    };
    const now = Date.now();
    f.lastHookAt = now;
    let changed = false;
    const cli = payload.session_id;
    if (typeof cli === "string" && cli && cli.length <= 200 && payload.agent_id === undefined && cli !== record.usage_session_id) {
      record.usage_session_id = cli;
      changed = true;
    }
    if (record.taken_over || record.closing) {
      // Theirs, or going: no turn of it counts.
    } else if (kind === "stop" || kind === "error") {
      record.first_turn_at ??= now;
      const text = (v: unknown): string => (typeof v === "string" ? v : "");
      record.turn = {
        at: now,
        kind,
        paused: kind === "stop" && this.inFlight(payload, record.first_turn_at, now),
        ...(kind === "error"
          ? { error: [text(payload.error), text(payload.error_details) || text(payload.last_assistant_message)].filter(Boolean).join(": ") || "unknown" }
          : {}),
      };
      record.handed_back_at = undefined;
      changed = true;
    } else {
      // The agent is at work again. A subagent's hook says so too, but says
      // nothing about the main turn that left something running.
      const keepTurn = payload.agent_id !== undefined && record.turn?.paused;
      if ((record.turn && !keepTurn) || record.handed_back_at !== undefined) {
        if (!keepTurn) record.turn = undefined;
        record.handed_back_at = undefined;
        changed = true;
      }
    }
    if (changed) this.deps.save(record);
  }

  /**
   * Is something still going to wake this agent? `background_tasks` and
   * `session_crons` are the Stop hook's; without them it is a hand-back. A
   * wake-up that repeats counts only for the quiet limit after the first turn
   * ended, or it would hold the run for ever.
   */
  private inFlight(payload: { background_tasks?: unknown; session_crons?: unknown }, firstTurnAt: number, now: number): boolean {
    const { background_tasks: tasks, session_crons: crons } = payload;
    if (Array.isArray(tasks) && tasks.length > 0) return true;
    if (!Array.isArray(crons)) return false;
    const { quietMs } = CONFIG.ticketRuns;
    const repeatsCount = quietMs === 0 || now - firstTurnAt < quietMs;
    return crons.some((c) => (c as { recurring?: unknown } | null)?.recurring !== true || repeatsCount);
  }

  /** Any change of a session, its ending included. */
  sessionChanged(session: PtySession): void {
    if (session.running) return;
    const f = this.bySession(session.id);
    if (f?.record.state === "started") this.ended(f, session);
  }

  takenOver(sessionId: string): void {
    const f = this.bySession(sessionId);
    if (f && f.record.state === "started") this.markTaken(f);
  }

  private markTaken(f: Followed): void {
    const { record } = f;
    if (record.taken_over) return;
    record.taken_over = true;
    record.turn = undefined;
    record.handed_back_at = undefined;
    this.deps.save(record);
  }

  // --- what others ask ----------------------------------------------------------

  follows(sessionId: string): boolean {
    return this.bySession(sessionId) !== undefined;
  }

  /** A run that has handed back holds no place under the run limit. */
  handedBack(runId: string): boolean {
    return this.followed.get(runId)?.record.handed_back_at !== undefined;
  }

  /** Is this session being closed, so that nobody may be handed it? */
  isClosing(sessionId: string): boolean {
    const f = this.bySession(sessionId);
    return Boolean(f?.record.closing && this.deps.manager.get(sessionId)?.running);
  }

  /** Resolves once this session's run ending is settled; undefined if none is owed. */
  endOwed(sessionId: string): Promise<void> | undefined {
    const f = this.bySession(sessionId);
    if (!f || f.record.state !== "started" || f.record.end_settled) return undefined;
    return new Promise((resolve) => f.waiters.push(resolve));
  }

  private bySession(sessionId: string): Followed | undefined {
    for (const f of this.followed.values()) if (f.record.session_id === sessionId) return f;
    return undefined;
  }

  // --- deciding -----------------------------------------------------------------

  private decide(record: RunRecord, result: RunEnding["outcome"], reason?: string): void {
    if (record.outcome) return;
    const safe = reason && mentionsAccessToken(reason) ? "see the daemon log" : reason;
    record.outcome = {
      result,
      ...(safe ? { reason: safe.slice(0, REASON_MAX) } : result === "failed" ? { reason: "failed" } : {}),
      at: Date.now(),
    };
    log.info("ticket run ended", {
      run: record.run_id,
      ticket: record.key ?? record.ticket,
      outcome: result,
      reason: record.outcome.reason,
    });
  }

  private ended(f: Followed, session: PtySession): void {
    const { record } = f;
    if (record.outcome) return;
    const { endReason, exitCode } = session.ending();
    if (record.turn?.kind === "error") {
      this.decide(record, "failed", `the turn ended on an API error: ${record.turn.error}`);
    } else if (endReason === "failed") {
      this.decide(record, "failed", session.runFailure?.reason ?? `exited ${exitCode ?? "?"}`);
    } else {
      this.decide(record, endReason);
    }
    record.turn = undefined;
    this.deps.save(record);
    void this.deliver(f);
  }

  private handBack(f: Followed, session: PtySession, quiet: boolean): void {
    const { record } = f;
    const { turn } = record;
    const silence = `no hook or output for ${duration(CONFIG.ticketRuns.quietMs)}; it may be waiting for an answer in its terminal`;
    if (turn?.kind === "error") {
      this.decide(record, "failed", `the turn ended on an API error: ${turn.error}`);
    } else if (session.runFailure) {
      this.decide(record, "failed", session.runFailure.reason);
    } else if (!quiet) {
      this.decide(record, "finished");
    } else {
      // Finished only if the last thing heard from it was the end of a turn.
      this.decide(record, turn || record.outcome ? "finished" : "failed", `the run went quiet: ${silence}`);
    }
    if (quiet) {
      log.warn("ticket run counted as handed back after going quiet", {
        run: record.run_id,
        session: record.session_id,
        outcome: record.outcome?.result,
      });
    }
    record.turn = undefined;
    record.handed_back_at = Date.now();
    this.deps.save(record);
  }

  private tick(): void {
    for (const f of this.followed.values()) {
      try {
        this.look(f);
      } catch (err) {
        log.error("following a ticket run threw", { run: f.record.run_id, ...describe(err) });
      }
      void this.deliver(f);
    }
  }

  private look(f: Followed): void {
    const { record } = f;
    if (record.state !== "started") return;
    const session = this.deps.manager.get(record.session_id);
    // Ahead of whether it is still running: its own exit does not show that
    // what it started went with it.
    if (record.closing) {
      if (!f.closed) void this.close(f, session);
      return;
    }
    if (!session) {
      if (f.orphan) void this.orphan(f);
      return;
    }
    if (!session.running) return this.ended(f, session);
    if (!session.isAutonomous) return this.markTaken(f);
    if (record.taken_over) return;
    const { settleMs, busySettleMs, quietMs, lingerMs } = CONFIG.ticketRuns;
    const now = Date.now();
    // A reply: the wait starts again at the next hand-back.
    if (record.handed_back_at !== undefined && session.lastLineAt > record.handed_back_at) {
      record.handed_back_at = undefined;
      this.deps.save(record);
    }
    // A gate is a question somebody may still answer. The time it is open
    // counts as heard from: nothing else moves while it is, so without this the
    // tick after a late answer finds the whole wait as silence.
    const asking = session.info().pendingPermissions > 0;
    if (asking) f.askedAt = now;

    const { turn } = record;
    if (turn && !turn.paused && !asking) {
      const hook = Math.max(turn.at, f.lastHookAt, f.askedAt);
      const heard = Math.max(hook, session.lastOutputAt, session.lastLineAt);
      if (now - heard >= settleMs || now - hook >= busySettleMs) return this.handBack(f, session, false);
    }
    const silentSince = Math.max(f.lastHookAt, f.askedAt, session.lastOutputAt, session.lastLineAt);
    if (quietMs > 0 && record.handed_back_at === undefined && !asking && now - silentSince >= quietMs) {
      return this.handBack(f, session, true);
    }
    if (
      lingerMs > 0 &&
      record.handed_back_at !== undefined &&
      !asking &&
      now - record.handed_back_at >= lingerMs &&
      // What the terminal did before this daemon was here is not known.
      now - f.since >= settleMs
    ) {
      if (now - session.lastOutputAt < settleMs) {
        record.handed_back_at = now;
        this.deps.save(record);
        return;
      }
      record.closing = true;
      // Unwritten, a restart would call the ending somebody's stop.
      if (!this.deps.save(record)) {
        record.closing = undefined;
        return;
      }
      log.info("closing a handed-back ticket run's session", {
        run: record.run_id,
        session: record.session_id,
        openSec: Math.round((now - record.handed_back_at) / 1000),
      });
      void this.close(f, session);
    }
  }

  // --- closing, and what a restart left -----------------------------------------

  /** Tried again until the confirmed stop says nothing of the session is left. */
  private async close(f: Followed, session: PtySession | undefined): Promise<void> {
    if (f.stopping || Date.now() < f.stopRetryAt) return;
    const { record } = f;
    f.stopping = true;
    try {
      if (session?.running) {
        const result = record.outcome?.result === "failed" ? "failed" : "finished";
        session.closeAs(result, result === "failed" ? record.outcome?.reason : undefined);
        session.kill();
        const deadline = Date.now() + EXIT_WAIT_MS;
        while (session.running && Date.now() < deadline) await wait(100);
      }
      f.closed = await this.confirm(f);
    } finally {
      f.stopping = false;
      f.stopRetryAt = Date.now() + STOP_RETRY_MS;
    }
  }

  /** True once nothing of the session is running. */
  private async confirm(f: Followed): Promise<boolean> {
    const stopped = await confirmedStop(f.record.session_id);
    if (stopped.gone || stopped.reason === "unsupported_host") return true;
    this.logOnce(f, "stop", "could not stop a ticket run's session — will keep trying", {
      pid: stopped.survivors.join(",") || undefined,
      detail: stopped.detail,
    });
    return false;
  }

  /**
   * A started run with no session in the registry. A supervisor that listened
   * and still runs is left alone (another build's, or one that can't be
   * reached); otherwise whatever is left is stopped, and the run has failed.
   */
  private async orphan(f: Followed): Promise<void> {
    if (f.stopping || Date.now() < f.stopRetryAt) return;
    const { record } = f;
    const id = record.session_id;
    if (record.outcome) {
      f.orphan = false;
      return;
    }
    f.stopping = true;
    try {
      const exit = readExitRecord(id);
      if (!exit && !f.killed && hasListened(id) && (await supervisorPids(id))?.length !== 0) return;
      if (!(await this.confirm(f))) return;
      // Its own exit may have been reported while we looked.
      if (this.deps.manager.get(id)) return;
      f.orphan = false;
      if (exit && exit.exitCode !== 0 && !f.killed) this.decide(record, "failed", `exited ${exit.exitCode}`);
      else if (exit) this.decide(record, f.killed ? "stopped" : "finished");
      else if (f.killed) this.decide(record, "stopped");
      else this.decide(record, "failed", "the session vanished: its supervisor was gone without an exit record");
      this.deps.save(record);
    } finally {
      f.stopping = false;
      f.stopRetryAt = Date.now() + STOP_RETRY_MS;
    }
  }

  // --- telling the tracker ----------------------------------------------------

  /**
   * One request at a time per run: the session first, then the ending, which the
   * tracker takes nothing after.
   */
  private async deliver(f: Followed): Promise<void> {
    const { record } = f;
    if (f.sending || record.end_settled || Date.now() < f.retryAt) return;
    const { tracker } = this.deps;
    const started = record.state === "started";
    const attach =
      started &&
      tracker.updateRun !== undefined &&
      !record.attached?.refused &&
      (!record.attached || record.attached.usage !== record.usage_session_id);
    const outcome = record.outcome;
    if (!attach && !outcome) return;
    f.sending = true;
    try {
      if (attach) {
        const usage = record.usage_session_id;
        try {
          await tracker.updateRun!(
            record.run_id,
            {
              session_ref: record.session_id,
              host: host(),
              ...(record.branch ? { branch: record.branch } : {}),
              ...(usage ? { usage_session_id: usage } : {}),
            },
            REQUEST_TIMEOUT_MS,
          );
          record.attached = { ...(usage ? { usage } : {}) };
        } catch (err) {
          if (this.lost(err)) return this.later(f, "could not tell the tracker a run's session", err);
          record.attached = { refused: true };
          // An ended run takes no changes, which is no fault.
          if (!(err instanceof TrackerHttpError && err.code === "run_ended")) {
            this.logOnce(f, "attach", "the tracker refused a run's session", { err: String(err).slice(0, 300) });
          }
        }
        this.deps.save(record);
        f.backoff = 0;
        return;
      }
      try {
        if (tracker.endRun) {
          await tracker.endRun(
            record.run_id,
            { outcome: outcome!.result, ...(outcome!.reason ? { reason: outcome!.reason } : {}) },
            REQUEST_TIMEOUT_MS,
          );
        }
        this.settle(f, tracker.endRun ? "accepted" : "refused");
      } catch (err) {
        if (this.lost(err)) return this.later(f, "could not report how a run ended", err);
        const status = (err as TrackerHttpError).status;
        if (status === 409) {
          log.info("the tracker had already ended this run", { run: record.run_id, ours: outcome!.result });
          this.settle(f, "accepted");
        } else {
          log.error(
            status === 403
              ? "the tracker refused a run's ending — its token must belong to the run's agent (DRYDOCK_AGENT_USER in Switchyard) and hold runs:write"
              : "the tracker refused a run's ending for good",
            { run: record.run_id, ticket: record.key ?? record.ticket, err: String(err).slice(0, 300) },
          );
          this.settle(f, "refused");
        }
      }
    } finally {
      f.sending = false;
    }
  }

  /**
   * Is it worth sending again? A refusal of this request is not; no answer, a
   * server's failure and a credential somebody can fix are. A 409 is final only
   * as `run_ended`.
   */
  private lost(err: unknown): boolean {
    if (!(err instanceof TrackerHttpError)) return true;
    const { status, code } = err;
    if (status === 409) return code !== "run_ended";
    return status !== 400 && status !== 403 && status !== 404 && status !== 422;
  }

  private later(f: Followed, message: string, err: unknown): void {
    const base = CONFIG.ticketRuns.retryMs;
    f.backoff = Math.min(f.backoff ? f.backoff * 2 : base, base * 120);
    f.retryAt = Date.now() + f.backoff;
    this.logOnce(f, message, `${message} — will try again`, { err: String(err).slice(0, 300) });
  }

  private settle(f: Followed, how: "accepted" | "refused"): void {
    f.record.end_settled = how;
    this.deps.save(f.record);
    for (const resolve of f.waiters.splice(0)) resolve();
  }

  private logOnce(f: Followed, kind: string, message: string, fields: Record<string, unknown>): void {
    if (f.logged.has(kind)) return;
    f.logged.add(kind);
    log.warn(message, { run: f.record.run_id, ticket: f.record.key ?? f.record.ticket, ...fields } as never);
  }
}

const duration = (ms: number): string =>
  ms >= 60 * 60 * 1000 ? `${Math.round(ms / (60 * 60 * 1000))}h` : ms >= 60 * 1000 ? `${Math.round(ms / (60 * 1000))}m` : `${Math.round(ms / 1000)}s`;
