// The rediscovery index (DRY-57).
//
// One directory of small files, one set per live session, which is how a
// restarted daemon finds the PTYs it used to own:
//
//   <id>.json          SessionMeta — everything needed to rebuild a PtySession
//   <id>.sock          the supervisor's unix socket (0600)
//   <id>.exit.json     written by the supervisor when the child exits
//   <id>.scrollback    the ring buffer, flushed once on exit
//   <id>.log           the supervisor's own stdio
//   <id>.tools         recent tool calls and the model (DRY-110; never input)
//   hooks/             the `--settings` files its agents start with (DRY-114)
//
// WHY A DIRECTORY AND NOT THE STATE STORE. It has to be readable at boot with
// no database — that's the default install, and DRY-28's `PostgresStore`
// deliberately connects nothing at boot so a dead database can never cost a
// PTY. A store that might be unreachable is the wrong place for the one record
// that decides whether a live agent is found or abandoned. This is a pidfile,
// not a table.
//
// PER-PORT, like the log file and the state file, and for the documented
// reason: the way to verify a change is a second daemon on a spare port
// (CLAUDE.md), and a shared directory would make that throwaway daemon adopt
// the dev daemon's live agents — reparenting them to a process about to be
// Ctrl-C'd. The cost of that choice is that moving a daemon's port abandons its
// sessions; DRYDOCK_SESSIONS_DIR is the deliberate way to move them with it.
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { CONFIG } from "./config.js";
import { log } from "./log.js";
import { expandHome } from "./repos.js";
import type { ToolHistoryFile } from "./tool-history.js";
import {
  PROTOCOL_VERSION,
  SUFFIX,
  socketName,
  type ExitRecord,
  type SessionMeta,
} from "./supervisor/wire.js";

/**
 * `sockaddr_un.sun_path` is 108 bytes on Linux and 104 on macOS, and bind()
 * fails with a bare ENAMETOOLONG that says nothing about which knob to turn.
 * Checked up front so a long home directory produces a sentence instead.
 */
const SUN_PATH_MAX = 100;

/** Owner-only. The daemon's TCP port is already unauthenticated (DRY-27), but
 * that is an argument for not opening a SECOND door: anything that can connect
 * to one of these sockets can type into that agent's terminal. */
const OWNER_ONLY = 0o600;

export interface SessionPaths {
  meta: string;
  sock: string;
  exit: string;
  scrollback: string;
  log: string;
  tools: string;
  ended: string;
}

let ensured = false;

/** The index directory, created on first use. */
export function sessionsDir(): string {
  const dir = expandHome(CONFIG.sessionsDir);
  if (!ensured) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    ensured = true;
  }
  return dir;
}

/**
 * Can the index still be read and written? (DRY-48)
 *
 * `expandHome(CONFIG.sessionsDir)` rather than `sessionsDir()`, deliberately:
 * that one creates the directory on first use, and a probe that repairs the
 * thing it is probing can only ever report success — it would answer `ok` about
 * a daemon whose live sessions are being written into a directory nothing will
 * ever adopt them from.
 *
 * Being honest about how much that buys today: the two spellings agree, because
 * `ensured` latches on the first call and `manager.reconcile()` makes that call
 * before the port binds — so `sessionsDir()` would not in fact recreate a
 * directory that vanished mid-run either. This is written not to depend on a
 * latch in another module, which is DRY-72 trap 12's rule; the harness's check
 * on it is a latch rather than a discriminator, and says so.
 *
 * Write access is checked as well as read, because the failure that costs
 * something is `writeMeta` — a session the daemon is running and cannot write
 * down is a session the next restart abandons.
 */
export function indexHealth(): { ok: boolean; dir: string; error?: string } {
  const dir = expandHome(CONFIG.sessionsDir);
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    fs.readdirSync(dir);
    return { ok: true, dir };
  } catch (err) {
    return { ok: false, dir, error: (err as Error).message };
  }
}

export function sessionPaths(id: string): SessionPaths {
  const dir = sessionsDir();
  return {
    meta: path.join(dir, `${id}${SUFFIX.meta}`),
    sock: path.join(dir, socketName(id)),
    exit: path.join(dir, `${id}${SUFFIX.exit}`),
    scrollback: path.join(dir, `${id}${SUFFIX.scrollback}`),
    log: path.join(dir, `${id}${SUFFIX.log}`),
    tools: path.join(dir, `${id}${SUFFIX.tools}`),
    ended: path.join(dir, `${id}${SUFFIX.ended}`),
  };
}

/**
 * Fail early and legibly if the socket path can't fit in a sockaddr_un. Called
 * before a spawn, so the error lands on the request that caused it rather than
 * inside a detached process whose stderr nobody is reading yet.
 */
export function assertSocketPathFits(id: string): void {
  const sock = sessionPaths(id).sock;
  if (Buffer.byteLength(sock) > SUN_PATH_MAX) {
    throw new Error(
      `session socket path is ${Buffer.byteLength(sock)} bytes, over the ~${SUN_PATH_MAX} ` +
        `byte unix-socket limit (${sock}). Set DRYDOCK_SESSIONS_DIR to something shorter.`,
    );
  }
}

/**
 * Write the metadata a restart reads back. Synchronous and rewritten whole:
 * it's a few hundred bytes, and the alternative — a partially updated index —
 * is a session the next boot can't identify.
 */
export function writeMeta(meta: SessionMeta): void {
  const file = sessionPaths(meta.id).meta;
  const tmp = `${file}.tmp`;
  // Write-then-rename so a daemon killed mid-write leaves the previous
  // generation intact rather than a truncated file. This index is read exactly
  // once, at boot, by a process that has no other way to find these sessions.
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), { mode: OWNER_ONLY });
  fs.renameSync(tmp, file);
}

function parseMeta(file: string): SessionMeta | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let meta: SessionMeta;
  try {
    meta = JSON.parse(raw) as SessionMeta;
  } catch (err) {
    log.warn("unreadable session metadata — skipping", { file, err: String(err) });
    return undefined;
  }
  // A metadata file from another build is skipped, not coerced. Guessing at a
  // field that changed meaning is how a session gets adopted with the wrong
  // permission mode — i.e. an agent that gates less than the host asked for.
  //
  // This — not the ProtocolMismatch check on the wire — is where a version skew
  // actually lands, because the supervisor refuses to start on foreign metadata
  // in the first place, so the two always agree. Hence the volume: an operator
  // upgrading mid-session needs to know they now have a live agent nothing can
  // reach, and the files are LEFT IN PLACE deliberately. Deleting them would
  // remove the only handle anything has on that process; a human can still find
  // it by pid and the supervisor keeps its PTY alive in the meantime.
  if (meta?.protocol !== PROTOCOL_VERSION || typeof meta.id !== "string") {
    log.error("session from a different Drydock build — cannot adopt, leaving it running", {
      file,
      found: meta?.protocol,
      expected: PROTOCOL_VERSION,
    });
    return undefined;
  }
  return meta;
}

/** Every session this directory knows about, oldest first. */
export function listMeta(): SessionMeta[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(sessionsDir());
  } catch (err) {
    log.warn("could not read the sessions directory", { err: String(err) });
    return [];
  }
  const metas: SessionMeta[] = [];
  for (const entry of entries) {
    // `.exit.json` also ends in `.json`; exclude it explicitly.
    if (!entry.endsWith(SUFFIX.meta) || entry.endsWith(SUFFIX.exit) || entry.endsWith(".tmp")) {
      continue;
    }
    const meta = parseMeta(path.join(sessionsDir(), entry));
    if (meta) metas.push(meta);
  }
  return metas.sort((a, b) => a.createdAt - b.createdAt);
}

export function readExitRecord(id: string): ExitRecord | undefined {
  try {
    const record = JSON.parse(fs.readFileSync(sessionPaths(id).exit, "utf8")) as ExitRecord;
    return record?.protocol === PROTOCOL_VERSION ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The scrollback the supervisor flushed on its way out.
 *
 * This is what makes a run that ended while the daemon was down still able to
 * produce a handoff document — DRY-49's artefacts are built from the transcript,
 * and before this the transcript died with the process.
 */
export function readScrollback(id: string): Buffer | undefined {
  try {
    return fs.readFileSync(sessionPaths(id).scrollback);
  } catch {
    return undefined;
  }
}

/** The supervisor's own log; empty when it has none. */
export function readSupervisorLog(id: string): string {
  try {
    return fs.readFileSync(sessionPaths(id).log, "utf8");
  } catch {
    return "";
  }
}

/** Write-then-rename and owner-only, as writeMeta. Throws; the caller decides. */
export function writeToolHistory(id: string, saved: ToolHistoryFile): void {
  const file = sessionPaths(id).tools;
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(saved), { mode: OWNER_ONLY });
  fs.renameSync(`${file}.tmp`, file);
}

export function readToolHistory(id: string): ToolHistoryFile | undefined {
  try {
    const saved = JSON.parse(fs.readFileSync(sessionPaths(id).tools, "utf8")) as ToolHistoryFile;
    return Array.isArray(saved?.calls) ? saved : undefined;
  } catch {
    return undefined; // none yet, or unreadable: an empty list, not a lost session
  }
}

/** See SUFFIX.ended. Throws; the caller decides. */
export function markEnded(id: string): void {
  fs.writeFileSync(sessionPaths(id).ended, "", { mode: OWNER_ONLY });
}

export function wasEnded(id: string): boolean {
  return fs.existsSync(sessionPaths(id).ended);
}

/** Drop every file for a session. Called once its record is safely in memory. */
export function forget(id: string): void {
  const p = sessionPaths(id);
  for (const file of [p.meta, p.exit, p.scrollback, p.sock, p.log, p.tools, `${p.tools}.tmp`, p.ended]) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* already gone — this runs on paths that may never have existed */
    }
  }
}

export type SocketProbe = "live" | "stale";

/**
 * Is a supervisor still listening here?
 *
 * The file existing proves nothing: a unix socket outlives the process that
 * bound it, so a supervisor killed with SIGKILL leaves one behind that looks
 * identical to a live one on disk. The only honest test is to connect —
 * ECONNREFUSED/ENOENT means the file is a corpse (herdr's `prepare_socket_path`
 * reaches the same conclusion the same way). Anything else is treated as live,
 * because wrongly declaring a socket stale unlinks the only handle we have on a
 * running agent.
 */
export function probeSocket(sock: string): Promise<SocketProbe> {
  return new Promise((resolve) => {
    const socket = net.connect(sock);
    const done = (result: SocketProbe): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.once("connect", () => done("live"));
    socket.once("error", (err: NodeJS.ErrnoException) =>
      done(err.code === "ECONNREFUSED" || err.code === "ENOENT" ? "stale" : "live"),
    );
    // A socket file whose supervisor is wedged (listening, not accepting) would
    // otherwise hold boot open forever, and boot is when every session is being
    // rediscovered at once.
    socket.setTimeout(2_000, () => done("stale"));
  });
}

/**
 * Every directory on this host where a daemon may be recording live sessions
 * (DRY-90).
 *
 * The index is per-PORT by design (see the header), which makes it exactly the
 * wrong shape for the one question the worktree reaper has to ask: worktrees
 * are NOT per-port. `DRYDOCK_WORKTREES_ROOT` defaults to one host-wide
 * `~/.drydock/worktrees`, so the prod daemon on :4318 can see — and would
 * happily reap — a worktree the dev daemon on :4317 has a live agent inside.
 * Its own registry answers "not in use" perfectly truthfully and the agent
 * loses its checkout mid-run (`git worktree remove` does not care that a
 * process is cwd'd in there).
 *
 * So liveness is read from disk, host-wide, rather than from this process's
 * memory. Two places are searched: the parent of whatever this daemon was
 * configured with, and the default `~/.drydock` — the second because a daemon
 * moved with `DRYDOCK_SESSIONS_DIR` must still see the ones that weren't.
 *
 * Residual gap, stated rather than papered over: a daemon whose sessions dir is
 * BOTH explicitly configured and outside those two parents is invisible here.
 * That is the same class of thing as a worktree root nobody shares, and the
 * answer is the same — if you move one, move the other.
 */
export function hostSessionsDirs(): string[] {
  const mine = sessionsDir();
  const parents = new Set([path.dirname(mine), expandHome("~/.drydock")]);
  const dirs = new Set([mine]);
  for (const parent of parents) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue; // no ~/.drydock on this host yet, or not ours to read
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith("sessions-")) {
        dirs.add(path.join(parent, entry.name));
      }
    }
  }
  return [...dirs];
}

/**
 * Every directory a session on this host is running in — its cwd and, when it
 * has one, its isolated worktree (DRY-90).
 *
 * Deliberately does NOT probe the sockets to tell a live supervisor from a
 * corpse (DRY-57 trap 1). A meta file that outlives its process belongs to a
 * daemon that was killed hard and has not restarted; reconciliation cleans it
 * up on that daemon's next boot, and until then the only cost of believing it
 * is one worktree that doesn't get reaped. Believing the opposite costs
 * somebody's running agent.
 */
export function occupiedDirs(): string[] {
  const out: string[] = [];
  for (const meta of hostMetas()) {
    if (typeof meta.cwd === "string") out.push(meta.cwd);
    if (typeof meta.worktree === "string") out.push(meta.worktree);
  }
  return out;
}

/** What every daemon on this host has on file about its sessions (DRY-139). */
export function hostMetas(): Array<Partial<SessionMeta>> {
  const out: Array<Partial<SessionMeta>> = [];
  for (const dir of hostSessionsDirs()) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(SUFFIX.meta) || entry.endsWith(SUFFIX.exit) || entry.endsWith(".tmp")) {
        continue;
      }
      // Read directly rather than through `parseMeta`, which logs a warning for
      // a protocol mismatch: another daemon on a different build is a NORMAL
      // thing to find here, and its sessions occupy their worktrees just the
      // same. Anything with a cwd counts, whatever version wrote it.
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf8")) as Partial<SessionMeta>;
        if (meta && typeof meta === "object") out.push(meta);
      } catch {
        /* half-written or not ours — nothing to learn from it */
      }
    }
  }
  return out;
}
