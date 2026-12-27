// The git work of starting a ticket's run (DRY-139).
//
// Apart from worktree.ts because nothing here may block: a fetch that hangs
// would otherwise freeze every terminal on the daemon. And unlike a spawn from
// the desk, which falls back to the plain checkout, every failure here refuses.
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { log } from "./log.js";
import { worktreesRoot } from "./worktree.js";

/** For the fetch, both of its round trips together. */
const FETCH_TIMEOUT_MS = 10 * 1000;
/** A checkout of a large repo, its post-checkout hook included. */
const CHECKOUT_TIMEOUT_MS = 5 * 60 * 1000;
const LOCAL_TIMEOUT_MS = 60 * 1000;
/** For the last of git's output, once git itself has exited. */
const DRAIN_MS = 1000;

/** Nobody is there to type a password, so git must fail rather than ask. */
const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
});

export class GitFailed extends Error {}

/** For a log line: git echoes remote URLs, which may carry a credential. */
const redact = (text: string): string => text.replace(/\/\/[^/@\s]+@/g, "//").slice(0, 1000);

/**
 * Run git without blocking. Detached, which gives it a session with no terminal
 * for ssh to prompt on, and a process group to kill whole at the deadline.
 *
 * Neither the deadline nor the answer waits for the pipes to close: whatever a
 * hook or helper leaves behind in a session of its own holds them open for as
 * long as it lives, and the group kill does not reach it.
 */
function git(cwd: string, args: string[], timeoutMs = LOCAL_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: gitEnv(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    const settle = (failure?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(drain);
      child.stdout.destroy();
      child.stderr.destroy();
      if (failure === undefined) resolve(out.trim());
      else reject(new GitFailed(`git ${args[0]}: ${failure}`));
    };
    const ended = (code: number | null): void =>
      settle(code === 0 ? undefined : redact(err.trim()) || `exit ${code}`);
    const deadline = setTimeout(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* already gone */
      }
      // git may not be gone yet; addStillRunning() is what guards its folder.
      settle(`timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    child.on("error", (e) => settle(e.message));
    child.on("exit", (code) => {
      clearTimeout(deadline);
      drain = setTimeout(() => ended(code), DRAIN_MS);
    });
    child.on("close", ended);
  });
}

const tryGit = (cwd: string, args: string[]): Promise<string | undefined> =>
  git(cwd, args).catch(() => undefined);

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Is `dir` itself the top of a git checkout, not just somewhere inside one? */
export async function isCheckout(dir: string): Promise<boolean> {
  const top = await tryGit(dir, ["rev-parse", "--show-toplevel"]);
  return top !== undefined && real(top) === real(dir);
}

export async function hasOrigin(repo: string): Promise<boolean> {
  return (await tryGit(repo, ["remote", "get-url", "origin"])) !== undefined;
}

/** One fetch at a time in each repository: two race for the same ref locks. */
const fetching = new Map<string, Promise<unknown>>();

/** The commit at the head of origin's default branch, as of now. */
export function fetchDefaultHead(repo: string): Promise<string> {
  const run = async (): Promise<string> => {
    const deadline = Date.now() + FETCH_TIMEOUT_MS;
    const left = (): number => Math.max(1, deadline - Date.now());
    const head = await git(repo, ["ls-remote", "--symref", "origin", "HEAD"], left());
    const branch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(head)?.[1];
    if (!branch) throw new GitFailed("origin names no default branch");
    const tracking = `refs/remotes/origin/${branch}`;
    await git(
      repo,
      // No background housekeeping, which would outlive the deadline.
      ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "--no-tags", "--no-recurse-submodules",
        "origin", `+refs/heads/${branch}:${tracking}`],
      left(),
    );
    return git(repo, ["rev-parse", "--verify", `${tracking}^{commit}`]);
  };
  const before = fetching.get(repo) ?? Promise.resolve();
  const next = before.then(run, run);
  fetching.set(repo, next.catch(() => {}));
  return next;
}

export type Existing =
  | { kind: "none" }
  | { kind: "ours" }
  | { kind: "other-branch"; head: string }
  | { kind: "not-a-worktree" };

/** What already sits at the ticket's worktree path. Reads only. */
export async function existingWorktree(repo: string, wtPath: string, branch: string): Promise<Existing> {
  if (!fs.existsSync(wtPath)) return { kind: "none" };
  const common = async (dir: string): Promise<string | undefined> => {
    const found = await tryGit(dir, ["rev-parse", "--git-common-dir"]);
    return found === undefined ? undefined : real(path.resolve(dir, found));
  };
  if (!fs.existsSync(path.join(wtPath, ".git")) || (await common(wtPath)) !== (await common(repo))) {
    return { kind: "not-a-worktree" };
  }
  const head = await tryGit(wtPath, ["symbolic-ref", "--short", "-q", "HEAD"]);
  return head === branch ? { kind: "ours" } : { kind: "other-branch", head: head ?? "(detached)" };
}

/** `git worktree add`, on the ticket's branch if it exists, else cut from `commit`. */
export async function addWorktree(repo: string, wtPath: string, branch: string, commit: string): Promise<void> {
  fs.mkdirSync(worktreesRoot(), { recursive: true });
  const exists = (await tryGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) !== undefined;
  await git(
    repo,
    exists ? ["worktree", "add", wtPath, branch] : ["worktree", "add", "--no-track", "-b", branch, wtPath, commit],
    CHECKOUT_TIMEOUT_MS,
  );
}

/** Behind `commit`, with nothing of its own: no changes and no commits it lacks. */
export async function canMoveForward(wtPath: string, commit: string): Promise<boolean> {
  if ((await tryGit(wtPath, ["rev-parse", "HEAD"])) === commit) return false;
  if ((await tryGit(wtPath, ["status", "--porcelain"])) !== "") return false;
  return (await tryGit(wtPath, ["merge-base", "--is-ancestor", "HEAD", commit])) !== undefined;
}

/**
 * SYNCHRONOUS on purpose: the caller has just checked that nobody is working in
 * this worktree, and no session may start between that and the files changing.
 */
export function moveForward(wtPath: string, commit: string): void {
  try {
    execFileSync("git", ["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", commit], {
      cwd: wtPath,
      env: gitEnv(),
      stdio: "ignore",
      timeout: LOCAL_TIMEOUT_MS,
    });
  } catch (err) {
    // It stays where it is: an ignored file is in the way, or git's own reason.
    log.warn("could not move the ticket's worktree forward — starting from where it is", {
      worktree: wtPath,
      err: redact(String(err)),
    });
  }
}

/** Is a `git worktree add` for this path still running, ours or a dead daemon's? */
export function addStillRunning(wtPath: string): boolean {
  if (process.platform !== "linux") return false;
  let pids: string[];
  try {
    pids = fs.readdirSync("/proc");
  } catch {
    return true; // cannot tell, so leave the folder for a later try
  }
  return pids.some((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      return argv.includes("worktree") && argv.includes("add") && argv.includes(wtPath);
    } catch {
      return false;
    }
  });
}

/**
 * Remove a worktree whose checkout never completed. No agent has run in it, so
 * nothing in it is anybody's work. Only ever a folder directly in our root.
 * SYNCHRONOUS for the reason on moveForward. Throws if the folder remains.
 */
export function removeUnfinished(repo: string, wtPath: string): void {
  if (path.dirname(path.resolve(wtPath)) !== path.resolve(worktreesRoot())) {
    throw new Error(`${wtPath} is not in the worktrees root`);
  }
  const run = (...args: string[]): void => {
    try {
      execFileSync("git", args, { cwd: repo, env: gitEnv(), stdio: "ignore", timeout: LOCAL_TIMEOUT_MS });
    } catch {
      /* the folder is what is checked below */
    }
  };
  // Twice: an interrupted add leaves its worktree locked.
  run("worktree", "remove", "--force", "--force", wtPath);
  if (fs.existsSync(wtPath)) {
    fs.rmSync(wtPath, { recursive: true, force: true });
    run("worktree", "prune");
  }
  if (fs.existsSync(wtPath)) throw new Error(`could not remove ${wtPath}`);
}
