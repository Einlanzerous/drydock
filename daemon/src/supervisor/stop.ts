// The confirmed stop (DRY-127): end every process of one session, and say
// whether they are really gone.
//
// Needed wherever the daemon gives up on a session it cannot talk to, so there
// is no socket to send Kill on. A process belongs to a session by one of two
// pieces of positive evidence:
//
//   - it is the supervisor whose command line names `<id>.json`;
//   - walking up from it, the first thing that says whose it is says this
//     session: a supervisor's command line, or DRYDOCK_SESSION_ID in an
//     environment. The variable is what finds an agent whose supervisor is dead.
//
// Command lines are asked before environments because a supervisor inherits its
// daemon's: a daemon started from inside a session carries that session's id,
// and so does every supervisor it launches.
//
// All of it is read from /proc, so elsewhere the answer is "cannot tell". A
// process that dropped the variable AND was orphaned before it was ever seen
// cannot be found.
import * as fs from "node:fs";
import * as path from "node:path";
import { sessionsDir } from "../sessions-dir.js";
import { SUFFIX } from "./wire.js";

const ENV_PREFIX = "DRYDOCK_SESSION_ID=";
const ENTRY_TAIL = `${path.sep}supervisor${path.sep}main.ts`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** How long SIGTERM gets before SIGKILL, and then how long SIGKILL gets. */
const TERM_GRACE_MS = 2 * 1000;
const KILL_WAIT_MS = 3 * 1000;
const POLL_MS = 100;

export type StopResult =
  | { gone: true; signalled: number[] }
  | {
      gone: false;
      /**
       * `unsupported_host`: no /proc. `refused`: not something this daemon may
       * stop, so nothing was signalled. `survivors`: still running, or could
       * not be checked.
       */
      reason: "unsupported_host" | "refused" | "survivors";
      detail: string;
      survivors: number[];
      signalled: number[];
    };

interface Proc {
  pid: number;
  ppid: number;
  /** Start time in clock ticks: tells a process from a later one with its pid. */
  start: string;
  /** Set when it is a session supervisor. */
  supervisor?: { id: string; dir: string };
}

/** Undefined once it is gone; a zombie counts, since it can run nothing. */
function readProc(pid: number): Proc | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The name is in parentheses and may hold spaces and parentheses itself.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X") return undefined;
    return { pid, ppid: Number(fields[1]), start: fields[19], supervisor: supervisorOf(pid) };
  } catch (err) {
    if (vanished(err)) return undefined;
    // Anything else (out of descriptors, say) must not read as "no such
    // process": that would be reporting gone for something never looked at.
    throw err;
  }
}

function vanished(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

/** A read another user's process refuses us. */
function forbidden(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

function supervisorOf(pid: number): Proc["supervisor"] {
  let argv: string[];
  try {
    argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  } catch (err) {
    if (vanished(err) || forbidden(err)) return undefined;
    throw err;
  }
  const [entry, meta] = argv.slice(-2);
  if (!meta || !entry.endsWith(ENTRY_TAIL) || !path.basename(argv[0]).startsWith("node")) return undefined;
  const id = path.basename(meta, SUFFIX.meta);
  return UUID.test(id) ? { id, dir: path.dirname(meta) } : undefined;
}

/**
 * The session named in a process's environment. Only this one variable is kept,
 * and nothing from the environment is ever logged.
 */
function sessionEnv(pid: number): string | undefined {
  try {
    const entries = fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    return entries.find((e) => e.startsWith(ENV_PREFIX))?.slice(ENV_PREFIX.length);
  } catch (err) {
    if (vanished(err) || forbidden(err)) return undefined;
    throw err;
  }
}

function snapshot(): Map<number, Proc> {
  const table = new Map<number, Proc>();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const proc = readProc(Number(name));
    if (proc) table.set(proc.pid, proc);
  }
  return table;
}

/** This daemon, what it runs under, and init: never signalled. */
function untouchable(table: Map<number, Proc>): Set<number> {
  const out = new Set([1]);
  for (let pid = process.pid; pid > 1 && !out.has(pid); pid = table.get(pid)?.ppid ?? 0) out.add(pid);
  return out;
}

function membersOf(id: string, table: Map<number, Proc>): Proc[] {
  const excluded = untouchable(table);
  const envs = new Map<number, string | undefined>();
  const env = (pid: number): string | undefined => {
    if (!envs.has(pid)) envs.set(pid, sessionEnv(pid));
    return envs.get(pid);
  };
  const belongs = (proc: Proc): boolean => {
    const seen = new Set<number>();
    for (let at: Proc | undefined = proc; at && at.pid > 1 && !seen.has(at.pid); at = table.get(at.ppid)) {
      seen.add(at.pid);
      if (at.supervisor) return at.supervisor.id === id;
      const named = env(at.pid);
      if (named !== undefined) return named === id;
    }
    return false;
  };
  return [...table.values()].filter((p) => !excluded.has(p.pid) && belongs(p));
}

/** The running supervisors whose command line names this session. */
export function supervisorPids(id: string): number[] {
  if (process.platform !== "linux") return [];
  return [...snapshot().values()].filter((p) => p.supervisor?.id === id).map((p) => p.pid);
}

/**
 * Which of these sessions have any process running (DRY-139)? Unlike
 * `membersOf` this leaves nobody out: a daemon running inside one of them is as
 * good a sign of life as any. Undefined where there is no /proc to ask.
 */
export function liveSessions(ids: ReadonlySet<string>): Set<string> | undefined {
  if (process.platform !== "linux") return undefined;
  const live = new Set<string>();
  for (const proc of snapshot().values()) {
    const id = proc.supervisor?.id ?? sessionEnv(proc.pid);
    if (id !== undefined && ids.has(id)) live.add(id);
  }
  return live;
}

function sameDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

/**
 * Stop every process of one session and check that they have gone. Bounded:
 * SIGTERM, SIGKILL after `graceMs`, and an answer `killWaitMs` after that.
 * Never throws, and removes no files: that is for the caller, once `gone`.
 */
export async function confirmedStop(
  id: string,
  { graceMs = TERM_GRACE_MS, killWaitMs = KILL_WAIT_MS } = {},
): Promise<StopResult> {
  const signalled = new Set<number>();
  const no = (
    reason: "unsupported_host" | "refused" | "survivors",
    detail: string,
    survivors: number[] = [],
  ): StopResult => ({ gone: false, reason, detail, survivors, signalled: [...signalled] });

  if (process.platform !== "linux") return no("unsupported_host", "processes can only be found through /proc");
  if (!UUID.test(id)) return no("refused", "not a session id");
  if (process.env.DRYDOCK_SESSION_ID === id) return no("refused", "this daemon runs inside that session");

  // Everything ever identified, kept by pid AND start time: an orphan with a
  // cleared environment stops looking like ours once its parent has gone.
  const tracked = new Map<string, number>();
  const sent = new Set<string>();
  const killAt = Date.now() + graceMs;
  const giveUpAt = killAt + killWaitMs;
  let empty = 0;
  try {
    for (;;) {
      const table = snapshot();
      // A supervisor of this id recording it somewhere else is another
      // daemon's, whatever the id says (a copied sessions dir).
      const foreign = [...table.values()].find(
        (p) => p.supervisor?.id === id && !sameDir(p.supervisor.dir, sessionsDir()),
      );
      if (foreign) return no("refused", "its supervisor belongs to another sessions directory", [foreign.pid]);

      for (const p of membersOf(id, table)) tracked.set(`${p.pid}:${p.start}`, p.pid);
      const live = [...tracked].filter(([key, pid]) => `${pid}:${table.get(pid)?.start}` === key);
      // Twice, because a fork can slip between the listing and the reads.
      empty = live.length ? 0 : empty + 1;
      if (empty === 2) return { gone: true, signalled: [...signalled] };
      if (Date.now() >= giveUpAt) {
        const pids = live.map(([, pid]) => pid);
        return no("survivors", `still running: pid ${pids.join(", ")}`, pids);
      }

      const signal = Date.now() >= killAt ? "SIGKILL" : "SIGTERM";
      for (const [key, pid] of live) {
        if (sent.has(`${key}:${signal}`)) continue;
        // Re-read at the last moment, so a reused pid is left alone.
        if (`${pid}:${readProc(pid)?.start}` !== key) continue;
        try {
          process.kill(pid, signal);
          sent.add(`${key}:${signal}`);
          signalled.add(pid);
        } catch {
          /* gone already, or not ours to signal: the next look says which */
        }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } catch (err) {
    return no("survivors", `could not check: ${String(err)}`, [...tracked.values()]);
  }
}
