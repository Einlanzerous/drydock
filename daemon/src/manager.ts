import { randomUUID } from "node:crypto";
import { CONFIG } from "./config.js";
import { log } from "./log.js";
import type { SessionHistoryRecorder } from "./history.js";
import {
  forget,
  listMeta,
  readExitRecord,
  readScrollback,
  readSupervisorLog,
  wasEnded,
} from "./sessions-dir.js";
import { ConnectionDropped, ProtocolMismatch, SupervisorLink } from "./supervisor/link.js";
import { confirmedStop, supervisorPids } from "./supervisor/stop.js";
import type { SessionMeta } from "./supervisor/wire.js";
import {
  PtySession,
  type GateEvent,
  type GateNotifier,
  type PresenceNotifier,
  type RunEndNotifier,
  type RunEndReason,
  type SessionEndNotifier,
  type SpawnOptions,
  type ToolNotifier,
} from "./session.js";

/** In-memory registry of live sessions. One per wrapped CLI / shell. */
export class SessionManager {
  private readonly sessions = new Map<string, PtySession>();

  /**
   * Spawns under way, by the id their agent already holds (DRY-124). Each
   * settles when its spawn does, so the spawn's own deadlines bound the wait.
   */
  private readonly spawning = new Map<string, Promise<void>>();
  /** What each of those was asked for, so a check can count it (DRY-139). */
  private readonly spawningOpts = new Map<string, SpawnOptions>();

  /**
   * Session history, when the tier keeps any (DRY-56).
   *
   * Injected rather than constructed here for the same reason the tracker is
   * injected into runs.ts: this class owns PTYs and must not grow an opinion
   * about databases. A no-op recorder on the file tier means no call site needs
   * a conditional.
   */
  private history?: SessionHistoryRecorder;

  useHistory(recorder: SessionHistoryRecorder): void {
    this.history = recorder;
  }

  /**
   * Subscribers to gate activity across *every* session (DRY-50). Kept on the
   * manager rather than per-session because the shell-wide stream must also
   * receive gates from sessions spawned after it connected — subscribing to
   * each session individually would silently miss exactly those.
   */
  private readonly gateListeners = new Set<(event: GateEvent) => void>();

  /** Subscribe to gate activity. Returns its own unsubscribe. */
  onGate(listener: (event: GateEvent) => void): () => void {
    this.gateListeners.add(listener);
    return () => this.gateListeners.delete(listener);
  }

  /** Tool-list changes across every session, same shape as the gates (DRY-110). */
  private readonly toolListeners = new Set<ToolNotifier>();

  onToolCall(listener: ToolNotifier): () => void {
    this.toolListeners.add(listener);
    return () => this.toolListeners.delete(listener);
  }

  private emitToolCall(...[session, call]: Parameters<ToolNotifier>): void {
    for (const listener of this.toolListeners) {
      // Called from inside the gate path, so a throwing subscriber would take
      // the hook's answer with it.
      try {
        listener(session, call);
      } catch (err) {
        log.warn("tool-call listener threw", { id: session.id, err: String(err) });
      }
    }
  }

  private emitGate(event: GateEvent): void {
    for (const listener of this.gateListeners) {
      // A subscriber that throws must not take down the gate that was being
      // announced — nor the sibling subscribers after it in the set. This
      // process is the lifetime of every live PTY (DRY-45).
      try {
        listener(event);
      } catch (err) {
        log.warn("gate listener threw", { type: event.type, err: String(err) });
      }
    }
  }

  /**
   * Subscribers to autonomous runs reaching a terminal state (DRY-49). Same
   * shape and the same reason as the gate listeners above: a run that ends has
   * to produce a durable artefact, and that work needs the tracker — which the
   * session must not import if it's to stay a thing that owns a PTY and
   * nothing else.
   */
  private readonly runEndListeners = new Set<(s: PtySession, r: RunEndReason) => void>();

  onRunEnd(listener: (session: PtySession, reason: RunEndReason) => void): () => void {
    this.runEndListeners.add(listener);
    return () => this.runEndListeners.delete(listener);
  }

  /**
   * Subscribers to ANY session ending — autonomous or not (DRY-64).
   *
   * Pointedly not `onRunEnd`. That one is gated on `autonomous` inside
   * `announceRunEnd` by design, because DRY-49's artefacts are for the runs
   * nobody watched; a client waiting to hear that the session it spawned has
   * exited has the opposite requirement. Hanging the event off the run-end path
   * would deliver it for a fraction of sessions and look like it worked — the
   * trap DRY-56 named when history took this notifier rather than that one.
   */
  private readonly sessionEndListeners = new Set<SessionEndNotifier>();

  onSessionEnd(listener: SessionEndNotifier): () => void {
    this.sessionEndListeners.add(listener);
    return () => this.sessionEndListeners.delete(listener);
  }

  /**
   * Subscribers to what a session is doing, start to end (DRY-107). Handed the
   * session, not a state: whoever reports it wants the state at sending time.
   */
  private readonly presenceListeners = new Set<PresenceNotifier>();

  onPresence(listener: PresenceNotifier): () => void {
    this.presenceListeners.add(listener);
    return () => this.presenceListeners.delete(listener);
  }

  private emitPresence(session: PtySession): void {
    for (const listener of this.presenceListeners) {
      // Called from the gate path and the exit handler, same rule as the rest.
      try {
        listener(session);
      } catch (err) {
        log.warn("presence listener threw", { id: session.id, err: String(err) });
      }
    }
  }

  /**
   * Async since DRY-57: a spawn now waits for a detached supervisor to bind its
   * socket before the session is real. Callers must await it — answering 201
   * before the socket exists makes every attach a race.
   */
  async create(
    opts: SpawnOptions,
    // Minted here so it is known before the supervisor starts the agent. A
    // caller that has to write it down first passes its own (DRY-139).
    id: string = randomUUID(),
  ): Promise<PtySession> {
    let settle!: () => void;
    this.spawning.set(id, new Promise((resolve) => (settle = resolve)));
    this.spawningOpts.set(id, opts);
    try {
      const session = await PtySession.spawn(id, opts, ...this.listeners());
      this.sessions.set(session.id, session);
      this.history?.started(session);
      // Unless it is over already, which its exit has reported.
      if (session.running) this.emitPresence(session);
      return session;
    } finally {
      this.spawning.delete(id);
      this.spawningOpts.delete(id);
      settle();
    }
  }

  /** Spawns under way, which `list` does not show yet. */
  pendingSpawns(): Array<[string, SpawnOptions]> {
    return [...this.spawningOpts];
  }

  /**
   * `get` for the agent's own hooks, which can arrive before its spawn is done
   * (DRY-124). Only an id being spawned waits; any other is answered at once.
   */
  async whenRegistered(id: string): Promise<PtySession | undefined> {
    await this.spawning.get(id);
    return this.get(id);
  }

  /**
   * Find the sessions this daemon owned before it stopped (DRY-57).
   *
   * Runs once at boot, before the port is listening, so the first `GET
   * /api/sessions` a browser makes already tells the truth. Every session in
   * the index is in one of three states, and the third is the one that used to
   * be silently lost:
   *
   *   supervisor alive        → adopt it; the agent never noticed we were gone
   *   ended, no daemon home   → rebuild it from the flushed transcript just far
   *                             enough to write the artefacts DRY-49 promised
   *   supervisor starting     → give it time, then adopt it (DRY-127)
   *   supervisor vanished     → stop whatever it left, then clean up
   *
   * Failures here are per-session and never fatal: a daemon that refuses to
   * boot because one index entry is malformed abandons all the others.
   *
   * `held` names sessions somebody else is settling, which are left alone here
   * and handed back through `reclaimOne` (DRY-139).
   */
  async reconcile(held: ReadonlySet<string> = new Set()): Promise<void> {
    const metas = listMeta().filter((meta) => !held.has(meta.id));
    if (metas.length === 0) return;
    log.info("reconciling sessions from the index", { found: metas.length });

    // In PARALLEL, because this runs before the port is bound and the daemon
    // answers nothing at all until it finishes. A supervisor that accepts but
    // never completes its handshake costs the full handshake timeout, and
    // sequentially that is N × 5s of a daemon that appears simply not to be
    // running. Bounded by the slowest single entry instead.
    //
    // The registry is filled afterwards, in the index's own createdAt order:
    // Promise.all preserves result order, but resolution order is a race, and
    // `list()` is Map insertion order — so building the map inside the tasks
    // would shuffle the desk on every restart.
    const adopted = await Promise.all(metas.map((meta) => this.reclaim(meta)));
    for (const session of adopted) {
      if (!session) continue;
      this.sessions.set(session.id, session);
      if (session.running) this.emitPresence(session);
    }

    log.info("reconciliation complete", { adopted: this.sessions.size });
  }

  /** `reconcile` for one session it was told to leave alone. */
  async reclaimOne(meta: SessionMeta): Promise<void> {
    const session = await this.reclaim(meta);
    if (!session) return;
    this.sessions.set(session.id, session);
    if (session.running) this.emitPresence(session);
  }

  /**
   * Work out what became of one indexed session, and hand back a live one if
   * there is a live one to hand back.
   *
   * Never throws: a daemon that refuses to boot because one index entry is
   * malformed abandons every other agent on the host.
   */
  private async reclaim(meta: SessionMeta): Promise<PtySession | undefined> {
    try {
      if (wasEnded(meta.id)) {
        await this.finishEnded(meta);
        return undefined;
      }
      let link = await this.dialIndexed(meta);
      // Launched just before we went down, and not listening yet.
      if (!link && !meta.killedAt) link = await this.awaitStarting(meta);
      if (link) {
        const session = PtySession.adopt(meta, link, ...this.listeners());
        // Somebody killed this before we went down, and the child evidently
        // didn't go — it ignored the signal, or we died inside the window
        // between sending it and seeing the exit. Finish what was asked for
        // rather than putting it back on the desk. Killing it again (rather
        // than just unlinking the files) matters: forgetting the socket would
        // strand the supervisor with nothing able to reach it ever again.
        if (meta.killedAt) {
          log.warn("adopted a session that was already killed — finishing the job", {
            id: meta.id,
            command: meta.command,
            killedAgoSec: Math.round((Date.now() - meta.killedAt) / 1000),
          });
          session.kill();
          // The link is deliberately LEFT OPEN. `detachSupervisor()` here would
          // destroy the socket in the same tick as the Kill frame was queued on
          // it, which can discard it unflushed — the one message this branch
          // exists to deliver. Keeping it means the Exit frame still arrives and
          // the session's own exit path removes the index files, finishing the
          // cleanup properly; the session object is simply never handed back to
          // the registry, so nothing renders it in the meantime.
          return undefined;
        }
        return session;
      }

      const exit = readExitRecord(meta.id);
      if (!exit) {
        await this.stopUnreachable(meta);
        return undefined;
      }

      // It ended while we were down. `handoff` already set means a previous
      // daemon got there first, so there is nothing owed and re-announcing
      // would post a second tracker comment for one run.
      //
      // A deliberate kill deliberately does NOT short-circuit here. It reaches
      // adoptExited as `stoppedByRequest` instead, so it ends up with exactly
      // what the live path gives it: the transcript kept, no tracker comment
      // (runs.ts returns before commenting on a `stopped` run). Skipping it
      // here instead would mean a run you stopped by hand keeps its handoff if
      // the daemon happened to see the exit and loses it if the daemon was down
      // for those few seconds — the same action, two outcomes, decided by
      // something nobody can observe.
      if (meta.handoff) {
        log.info("session ended while the daemon was down — artefacts already written", {
          id: meta.id,
          exitCode: exit.exitCode,
          handoff: meta.handoff,
        });
        // The artefacts were about an earlier moment, a turn handed back. That
        // the process then ended is still news to the tracker (DRY-107).
        const over = PtySession.adoptExited(meta, exit.exitCode, exit.endedAt, undefined);
        // Closed by the daemon itself, which went down before history heard (DRY-140).
        if (over.closedByDaemon) this.history?.ended(over);
        this.emitPresence(over);
        forget(meta.id);
        return undefined;
      }

      log.info("session ended while the daemon was down", {
        id: meta.id,
        command: meta.command,
        ticket: meta.ticket,
        exitCode: exit.exitCode,
        autonomous: meta.autonomous || undefined,
        stopped: meta.killedAt ? true : undefined,
      });
      const session = PtySession.adoptExited(
        meta,
        exit.exitCode,
        exit.endedAt,
        readScrollback(meta.id),
        ...this.listeners(),
      );
      // History has to learn about this one too, or it has a hole exactly where
      // the daemon was absent — which is the case a tombstone exists for.
      //
      // History alone, not `emitSessionEnd`: THIS session ended while nobody was
      // running, and it is rebuilt and finished inside reconcile — which is over
      // before the port is bound, so a session-exit event (DRY-64) would be
      // written to a stream that cannot exist yet. A consumer that was away for
      // it learns the way it learns anything that happened while it was gone: by
      // reading the list, into which this session is deliberately never put.
      //
      // Note that is a claim about this path only, not about reconciliation. The
      // `meta.killedAt` branch above leaves its link OPEN and waits for a child
      // that may take seconds to die, so its exit routinely lands after the port
      // is up and does emit — for an id no client has ever listed. That is the
      // honest frame rather than a stray one: whoever asked for that kill asked
      // before the daemon went down, and this is the only confirmation it will
      // ever get.
      this.history?.ended(session);
      // Not returned to the registry. It is a dead session with no PTY behind
      // it, so putting it in `/api/sessions` would draw a pane for something
      // that can never produce another byte; the durable record of a run is its
      // handoff document, which is exactly what this call writes.
      // (DRY-56's tombstones are the surface that changes this.)
      session.announceMissedEnding();
      this.emitPresence(session);
      session.forgetFiles();
      return undefined;
    } catch (err) {
      // Defence in depth. A build mismatch is normally caught a layer earlier,
      // when the metadata is parsed (see sessions-dir.ts) — the supervisor
      // refuses to start on foreign metadata, so the two always agree in
      // practice. If it ever does reach the wire, the rule is the same: the
      // supervisor keeps holding its PTY, and its files are LEFT ALONE because
      // they are the only handle anything has on that process.
      if (err instanceof ProtocolMismatch) {
        log.error("cannot adopt a session from a different Drydock build — leaving it running", {
          id: meta.id,
          err: err.message,
        });
        return undefined;
      }
      log.warn("could not reconcile a session — skipping it", { id: meta.id, err: String(err) });
      return undefined;
    }
  }

  /**
   * A daemon already reported this one over but could not confirm its processes
   * stopped (DRY-127). Never adopted, never announced again: stopped if it can be.
   */
  private async finishEnded(meta: SessionMeta): Promise<void> {
    // With a record the child has since ended by itself, so nothing is stopped.
    if (!readExitRecord(meta.id)) {
      const stopped = await confirmedStop(meta.id);
      if (!stopped.gone && stopped.reason !== "unsupported_host") {
        log.error("could not stop an ended session — keeping its files", {
          id: meta.id,
          detail: stopped.detail,
        });
        return;
      }
      log.warn("stopped what an ended session had left running", {
        id: meta.id,
        stopped: stopped.signalled.join(",") || undefined,
      });
    }
    forget(meta.id);
  }

  /** Undefined when there is no supervisor to talk to. */
  private async dialIndexed(meta: SessionMeta): Promise<SupervisorLink | undefined> {
    try {
      return await SupervisorLink.connect(meta.id);
    } catch (err) {
      // A supervisor on its way out drops whoever dials it, having written its
      // exit record first: with one, the child is over (DRY-125). Without one it
      // may only have dropped us, so its files stay.
      if (!(err instanceof ConnectionDropped) || !readExitRecord(meta.id)) throw err;
      return undefined;
    }
  }

  /**
   * A supervisor that is running and has not opened its socket yet is not dead
   * (DRY-127). Waits for it, as the spawn that launched it would have.
   */
  private async awaitStarting(meta: SessionMeta): Promise<SupervisorLink | undefined> {
    const deadline = Date.now() + CONFIG.spawnReadyMs;
    while (Date.now() < deadline && !readExitRecord(meta.id) && !hasListened(meta.id)) {
      // Only a look that worked and found none ends the wait (DRY-143).
      if ((await supervisorPids(meta.id))?.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
      const link = await this.dialIndexed(meta);
      if (link) return link;
    }
    // It may have bound between the first dial and the look for its process.
    return readExitRecord(meta.id) ? undefined : this.dialIndexed(meta);
  }

  /**
   * No socket and no parting note. Either the supervisor was killed outright, or
   * it never got as far as listening. An agent that ignores hang-up survives
   * both, so look before forgetting the only record of it (DRY-127).
   */
  private async stopUnreachable(meta: SessionMeta): Promise<void> {
    // One that did listen and still runs is a session somebody may be relying
    // on, with its socket gone. Stopping it would be a guess.
    const running = await supervisorPids(meta.id);
    // Unknown counts as running: stopping it would be the worse guess (DRY-143).
    if (running?.length !== 0 && hasListened(meta.id) && !meta.killedAt) {
      log.error(
        running
          ? "a supervisor is running but cannot be reached — leaving it"
          : "cannot tell whether a supervisor is running — leaving the session",
        { id: meta.id, supervisorPid: running?.join(",") },
      );
      return;
    }
    const stopped = await confirmedStop(meta.id);
    if (!stopped.gone && stopped.reason !== "unsupported_host") {
      log.error("could not stop a session nothing can reach — keeping its files", {
        id: meta.id,
        detail: stopped.detail,
      });
      return;
    }
    log.warn("session supervisor vanished without an exit record — nothing to recover", {
      id: meta.id,
      command: meta.command,
      ticket: meta.ticket,
      ageSec: Math.round((Date.now() - meta.createdAt) / 1000),
      stopped: stopped.signalled.join(",") || undefined,
    });
    forget(meta.id);
  }

  /** The notifiers every PtySession factory takes, in order. */
  private listeners(): [
    GateNotifier,
    RunEndNotifier,
    SessionEndNotifier,
    ToolNotifier,
    PresenceNotifier,
  ] {
    return [
      (event) => this.emitGate(event),
      (s, reason) => this.emitRunEnd(s, reason),
      (s) => this.emitSessionEnd(s),
      (s, call) => this.emitToolCall(s, call),
      (s) => this.emitPresence(s),
    ];
  }

  /**
   * One session ending, fanned out to history and to whoever is streaming.
   *
   * History first, and not merely by habit: it is the durable record, and a
   * subscriber is a browser's event stream — a socket that died mid-frame must
   * not be able to cost a tombstone.
   *
   * Guarded on its own account too, which it was NOT before this became a
   * fan-out and had no need to be. `notifyEnded` is called from `onExit` with
   * `forget()` still to come, so a throw here would take the whole ending with
   * it: no subscriber hears the exit, and the index files survive into the next
   * boot, where an exit record still on disk means "nobody was home" and earns
   * the run a second handoff document. One recorder having a bad day must not
   * buy that.
   */
  private emitSessionEnd(session: PtySession): void {
    try {
      this.history?.ended(session);
    } catch (err) {
      log.warn("recording a session ending threw", { id: session.id, err: String(err) });
    }
    for (const listener of this.sessionEndListeners) {
      // Same rule as the two fan-outs above (DRY-45): this process is the
      // lifetime of every live PTY, so a throwing subscriber may take neither
      // the process nor its siblings in the set with it.
      try {
        listener(session);
      } catch (err) {
        log.warn("session-end listener threw", { id: session.id, err: String(err) });
      }
    }
  }

  private emitRunEnd(session: PtySession, reason: RunEndReason): void {
    for (const listener of this.runEndListeners) {
      // Writing a handoff or reaching a tracker can fail in a dozen ways, none
      // of which may take down the process that owns every live PTY (DRY-45).
      try {
        listener(session, reason);
      } catch (err) {
        log.warn("run-end listener threw", { id: session.id, reason, err: String(err) });
      }
    }
  }

  get(id: string): PtySession | undefined {
    return this.sessions.get(id);
  }

  list(): PtySession[] {
    return [...this.sessions.values()];
  }

  /**
   * The sessions `viewer` is allowed to know about (DRY-27).
   *
   * Every surface an account sees goes through this rather than `list()` —
   * /api/sessions, the gate stream's snapshot, the sweep. A read token is not an
   * account, and reader.ts filters `list()` by `watchable` instead (DRY-106). `list()` survives for
   * the ones whose audience is the HOST rather than a browser: the crash
   * inventory and /healthz's count, where filtering by an account would make an
   * operator's census depend on who asked.
   */
  listFor(viewer: string): PtySession[] {
    return this.list().filter((s) => s.visibleTo(viewer));
  }

  /** How many live sessions this account owns — see Auth.removeUser (DRY-27). */
  liveSessionsFor(owner: string): number {
    return this.list().filter((s) => s.running && s.ownedBy(owner) && s.owner === owner).length;
  }

  /**
   * Hand every live session owned by `from` to `to`. Returns how many moved.
   *
   * The runtime half of `adoptOwner` (DRY-27): that one moves database rows
   * when the first account is seeded, and this one moves the PTYs that are
   * still running. Without it, turning multi-user on strands every session
   * spawned before it — they carry the pre-accounts owner, which is a real
   * string that matches nobody, so they become invisible and unkillable rather
   * than merely unowned.
   */
  adoptSessions(from: string, to: string, toName?: string): number {
    let moved = 0;
    for (const session of this.sessions.values()) {
      if (session.owner === from) {
        // The NAME moves with the id, or every adopted card goes on labelling
        // itself with the pre-accounts login name — which is nobody, on a desk
        // that now has real ones.
        session.adoptOwner(to, toName);
        moved += 1;
      }
    }
    return moved;
  }

  /**
   * Let go of every supervisor WITHOUT killing anything (DRY-57).
   *
   * Called on shutdown. The distinction this method exists to make is the whole
   * ticket: closing our end of a socket is not the same as ending a session,
   * and the agents on the other side keep working while we're away.
   */
  detachAll(): void {
    for (const session of this.sessions.values()) session.detachSupervisor();
  }

  remove(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.kill();
    this.sessions.delete(id);
    // This is the moment a session stops existing as far as /api/sessions is
    // concerned. Log it here, not just in kill(): "it vanished from the list"
    // is one of the disappearances DRY-45 has to be able to explain.
    log.info("session removed from registry", { id, remaining: this.sessions.size });
  }
}

/** Its own log says it once bound its socket: it finished starting. */
export function hasListened(id: string): boolean {
  return /\[drydock\/sup\] listening\b/.test(readSupervisorLog(id));
}
