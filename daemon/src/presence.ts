// Telling the tracker which sessions are live on a ticket (DRY-107).
//
// Beside the sessions, never in their way: every entry point here is synchronous,
// returns at once and swallows its own failures, so a tracker that is down or slow
// costs a log line. What each answer means is Switchyard's contract (SWY-624,
// docs/agents.md § Reporting presence).
import * as os from "node:os";
import { log } from "./log.js";
import type { PtySession } from "./session.js";
import { TrackerHttpError, type PresenceReport, type TrackerProvider } from "./tracker/types.js";

export interface PresenceOptions {
  /** How often an unchanged state is said again. 0 reports nothing at all. */
  heartbeatMs: number;
  /** Deadline on one report. Short, because a newer one is waiting behind it. */
  timeoutMs?: number;
  /** First wait before a lost `done` is sent again; doubles up to a minute. */
  retryMs?: number;
  /** How long a `done` is retried. After that the tracker's silence limit covers it. */
  retryForMs?: number;
  /** How long a `done` waits to learn whether the run-end comment was posted. */
  commentWaitMs?: number;
  /**
   * For a session whose run's ending is still to be accepted (DRY-140): a `done`
   * that arrives first is recorded as an ending nobody explained, so it waits
   * for this, `holdMs` at most.
   */
  hold?: (sessionId: string) => Promise<unknown> | undefined;
  holdMs?: number;
}

const MAX_RETRY_WAIT_MS = 60 * 1000;

/** What one answer means for the reports still to come. */
type Outcome = "ok" | "dropped" | "lost" | "stop";

interface Entry {
  session: PtySession;
  /** The state last sent, so a change that is not one sends nothing. */
  said?: string;
  /** Something to say. Set while a report is in flight, it coalesces. */
  due: boolean;
  sending: boolean;
  /** The tracker refused this session for good. */
  stopped: boolean;
  /** Its row is `done` but the session is not: say so until one lands. */
  resume: boolean;
  logged: Set<string>;
  beat?: NodeJS.Timeout;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms).unref());

export class PresenceReporter {
  private readonly entries = new Map<string, Entry>();
  private readonly host = (os.hostname().trim() || "unknown").slice(0, 200);
  private readonly opts: Required<PresenceOptions>;

  constructor(
    private readonly tracker: TrackerProvider,
    opts: PresenceOptions,
  ) {
    this.opts = {
      timeoutMs: 5 * 1000,
      retryMs: 5 * 1000,
      retryForMs: 10 * 60 * 1000,
      commentWaitMs: 30 * 1000,
      hold: () => undefined,
      holdMs: 10 * 60 * 1000,
      ...opts,
    };
  }

  /** A session started, changed or ended. Read here, so callers only say "look". */
  changed(session: PtySession): void {
    if (!this.opts.heartbeatMs || !this.tracker.capabilities.presence || !this.tracker.presence) return;
    if (!session.reportsPresence) return;
    let entry = this.entries.get(session.id);
    if (!entry) {
      entry = {
        session,
        due: false,
        sending: false,
        stopped: false,
        resume: false,
        logged: new Set(),
      };
      this.entries.set(session.id, entry);
      if (session.running) this.startBeat(entry);
    }
    if (!session.running) clearInterval(entry.beat);
    else if (entry.said === stateKey(session)) return;
    this.say(entry);
  }

  /**
   * Kept here rather than driven from the registry: `/kill` drops a session from
   * that before its process has gone, and it is still running until then.
   */
  private startBeat(entry: Entry): void {
    entry.beat = setInterval(() => this.say(entry), this.opts.heartbeatMs);
    entry.beat.unref();
  }

  private say(entry: Entry): void {
    entry.due = true;
    if (entry.sending) return;
    entry.sending = true;
    void this.drain(entry).catch((err) =>
      log.warn("presence reporting threw", { id: entry.session.id, err: String(err) }),
    );
  }

  /** One report at a time per session, always of the state it is in by then. */
  private async drain(entry: Entry): Promise<void> {
    const { session } = entry;
    try {
      await null; // a gate opening is two changes in one tick, and one report
      while (entry.due) {
        entry.due = false;
        if (!session.running) {
          this.entries.delete(session.id);
          if (!entry.stopped) await this.sendDone(entry);
          return;
        }
        if (entry.stopped) return;
        const waitingOn = session.waitingFor;
        entry.said = stateKey(session);
        await this.send(entry, {
          state: waitingOn ? "waiting" : "working",
          ...(waitingOn ? { waiting_on: waitingOn } : {}),
        });
      }
    } finally {
      // In the same tick as the last look at `due`, or a change could fall between.
      entry.sending = false;
    }
  }

  /**
   * The one report no heartbeat repairs, so it alone is retried.
   *
   * It waits for the run-end comment to settle first: `ending_commented` is what
   * keeps the ticket from announcing one ending twice, and claiming a comment
   * that then failed would leave it announced nowhere.
   */
  private async sendDone(entry: Entry): Promise<void> {
    const { session } = entry;
    const held = this.opts.hold(session.id);
    if (held) await Promise.race([held, sleep(this.opts.holdMs)]);
    if (session.outcomePosting) {
      await Promise.race([session.outcomePosting, sleep(this.opts.commentWaitMs)]);
    }
    const giveUpAt = Date.now() + this.opts.retryForMs;
    let wait = this.opts.retryMs;
    for (;;) {
      const outcome = await this.send(entry, {
        state: "done",
        ...(session.endingCommented ? { ending_commented: true } : {}),
      });
      if (outcome !== "lost") return;
      if (Date.now() + wait > giveUpAt) {
        log.warn("gave up reporting that a session ended", { id: session.id, ticket: session.ticket });
        return;
      }
      await sleep(wait);
      wait = Math.min(wait * 2, MAX_RETRY_WAIT_MS);
    }
  }

  private async send(
    entry: Entry,
    state: Pick<PresenceReport, "state" | "waiting_on" | "ending_commented">,
  ): Promise<Outcome> {
    const resume = entry.resume && state.state !== "done";
    try {
      await this.tracker.presence!(
        entry.session.ticket!,
        {
          source: "drydock",
          host: this.host,
          session_ref: entry.session.id,
          ...state,
          ...(resume ? { resume: true } : {}),
        },
        this.opts.timeoutMs,
      );
      if (state.state !== "done") entry.resume = false;
      // So an outage that comes back is logged again.
      entry.logged.clear();
      return "ok";
    } catch (err) {
      const outcome = this.refused(entry, err);
      if (outcome === "dropped" && isEnded(err) && !resume && entry.session.running) {
        entry.resume = true;
        entry.due = true; // still running: say it again, with `resume`
      }
      return outcome;
    }
  }

  private refused(entry: Entry, err: unknown): Outcome {
    const status = err instanceof TrackerHttpError ? err.status : 0;
    // The row was ended and this session was not, which is ours to correct.
    if (isEnded(err)) return "dropped";
    if (status === 401 || status === 403 || status === 404) {
      entry.stopped = true;
      clearInterval(entry.beat);
      this.logOnce(entry, `${status}`, "the tracker refused a presence report — not reporting this session", err);
      return "stop";
    }
    // 408 and 429 are "not now", like a 5xx or no answer at all.
    const lost = status < 400 || status >= 500 || status === 408 || status === 429;
    this.logOnce(entry, lost ? "lost" : `${status}`, "could not report presence — the session is unaffected", err);
    return lost ? "lost" : "dropped";
  }

  /** Once per kind of failure: a tracker that is down fails a beat a minute. */
  private logOnce(entry: Entry, kind: string, message: string, err: unknown): void {
    if (entry.logged.has(kind)) return;
    entry.logged.add(kind);
    log.warn(message, { id: entry.session.id, ticket: entry.session.ticket, err: String(err).slice(0, 300) });
  }
}

const stateKey = (session: PtySession): string => session.waitingFor ?? "working";

const isEnded = (err: unknown): boolean =>
  err instanceof TrackerHttpError && err.status === 409 && err.code === "session_ended";
