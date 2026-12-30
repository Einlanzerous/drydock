// Runs the harnesses a pull request runs (DRY-146), one group per CI job, and
// fails on anything that did not really run.
//
//   (cd daemon && node --import tsx ../scripts/verify/ci.mts <group>)
//
// Adding a harness is one line in CHECKS. It has to start its own daemons on
// ports of its own, clean up after itself, and need no browser and no real
// agent; run it several times over before adding it, since a flaky required
// check is worse than none. A group is a job in pr-checks.yml's matrix.
//
// A harness exits 0 when it SKIPS part of itself, which by hand is a line
// somebody reads and in CI is a green tick. So a SKIP fails the run unless the
// entry below names it, and so does a harness that printed no passing check.
//
// Linux only. It runs the harnesses with no DRYDOCK_* and no ONLY in their
// environment. The database ones read DRY106_DATABASE_URL and friends, which
// must point at a THROWAWAY Postgres.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

interface Check {
  name: string;
  group: "access" | "sessions" | "ticket-runs" | "run-endings";
  env?: Record<string, string>;
  /** Skips that are expected on a runner, by the start of their name. */
  maySkip?: string[];
}

/** The stand-in CLI checks only: otherwise these also drive a real `claude`. */
const STUB = { STUB_ONLY: "1" };

const CHECKS: Check[] = [
  // Who may do what: the three sign-in modes, the three token kinds, both state backends.
  { name: "read-token", group: "access" },
  { name: "answer-token", group: "access" },
  { name: "start-prefix", group: "access" },
  { name: "login-rate", group: "access" },
  { name: "browser-origin", group: "access" },
  // Its last section reads the sessions dir with the previous release.
  { name: "tool-history", group: "access", maySkip: ["the sidecar is not read as a session"] },
  { name: "tracker-cache-unit", group: "access" },
  { name: "ticket-brief", group: "access" },
  { name: "tracker-getticket", group: "access" },
  { name: "ticket-thread", group: "access" },

  // Gates, hooks and a session's life.
  { name: "agent-caption", group: "sessions" },
  { name: "permission-mode", group: "sessions" },
  { name: "hands-off", group: "sessions", env: STUB },
  { name: "accept-edits", group: "sessions", env: STUB },
  { name: "unattended-gates", group: "sessions", env: STUB },
  { name: "mcp-gate", group: "sessions", env: STUB },
  { name: "gate-lifetime", group: "sessions" },
  // The rest of it compares against the previous release, with the real CLI.
  { name: "hook-settings", group: "sessions", env: STUB, maySkip: ["upgrade, rollback and real CLI"] },
  { name: "early-hooks", group: "sessions" },
  { name: "boot-during-exit", group: "sessions" },
  { name: "confirmed-stop", group: "sessions" },
  { name: "presence", group: "sessions" },
  { name: "health", group: "sessions" },

  // Starting a ticket's run, and reporting how it ended. About five minutes each.
  { name: "ticket-runs", group: "ticket-runs" },
  { name: "ticket-run-endings", group: "run-endings" },
];

/** A harness that hangs is killed, and counted as a failure. */
const TIMEOUT_MS = 9 * 60 * 1000;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const group = process.argv[2];
const chosen = CHECKS.filter((c) => c.group === group);
if (!chosen.length) {
  console.error(`usage: ci.mts <${[...new Set(CHECKS.map((c) => c.group))].join("|")}>`);
  process.exit(2);
}

const base = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_") && k !== "ONLY"),
);

const pids = (): string[] => fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p));
const before = new Set(pids());

/**
 * Processes that appeared since this run started and are its doing: anything out
 * of this checkout (daemons and supervisors are). On a CI runner, where nothing
 * else is going on, anything working in /tmp too, which is where the harnesses
 * put their stand-in agents.
 */
function leftovers(): { pid: number; what: string }[] {
  const out: { pid: number; what: string }[] = [];
  for (const pid of pids()) {
    if (before.has(pid) || Number(pid) === process.pid) continue;
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      const ours =
        argv.includes(`${ROOT}/`) ||
        cwd.startsWith(`${ROOT}/`) ||
        (process.env.CI !== undefined && (argv.includes("/tmp/") || cwd.startsWith("/tmp/")));
      if (ours) out.push({ pid: Number(pid), what: `${argv.slice(0, 200)} (in ${cwd})` });
    } catch {
      /* gone, or not ours to read */
    }
  }
  return out;
}

function run(check: Check): Promise<{ code: number | string; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", ["--import", "tsx", path.join(HERE, `${check.name}.mts`)], {
      cwd: path.join(ROOT, "daemon"),
      env: { ...base, ...check.env },
      stdio: ["ignore", "pipe", "pipe"],
      // A group of its own, so a hung harness takes its daemons with it.
      detached: true,
    });
    let output = "";
    const collect = (data: Buffer): void => {
      output += data;
      process.stdout.write(data);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      process.kill(-child.pid!, "SIGKILL");
    }, TIMEOUT_MS);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? "timed out" : (code ?? String(signal)), output });
    });
  });
}

const failed: string[] = [];
const summary: string[] = [];
for (const check of chosen) {
  const inCi = process.env.GITHUB_ACTIONS === "true";
  console.log(inCi ? `::group::${check.name}` : `\n=== ${check.name}`);
  const started = Date.now();
  const { code, output } = await run(check);
  const seconds = Math.round((Date.now() - started) / 1000);
  if (inCi) console.log("::endgroup::");

  const lines = output.split("\n");
  const passes = lines.filter((l) => /^\s*(PASS|ok)\b/.test(l)).length;
  const why: string[] = [];
  if (code !== 0) why.push(code === "timed out" ? code : `exit ${code}`);
  if (!passes) why.push("no check passed");
  for (const line of lines) {
    const skipped = /^\s*SKIP(?:PED)?\s+(.*)/.exec(line)?.[1];
    if (skipped && !check.maySkip?.some((name) => skipped.startsWith(name))) {
      why.push(`skipped: ${skipped}`);
    }
  }
  // A moment for what was told to stop to be gone.
  let left = leftovers();
  for (let i = 0; i < 20 && left.length; i++) {
    await new Promise((r) => setTimeout(r, 500));
    left = leftovers();
  }
  for (const { pid, what } of left) {
    why.push(`left a process behind: ${pid} ${what}`);
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }

  summary.push(`${why.length ? "FAIL" : "ok  "}  ${check.name}: ${passes} passed, ${seconds}s`);
  if (why.length) {
    failed.push(check.name);
    for (const reason of why) {
      summary.push(`        ${reason}`);
      // Said again as an annotation, which is what a red job shows first.
      if (inCi) console.log(`::error title=${check.name}::${reason}`);
    }
    // The failing checks, out of a log that can run to thousands of lines.
    summary.push(...lines.filter((l) => /^\s*FAIL\b/.test(l)).slice(0, 20));
  }
}

console.log(`\n${group}:\n${summary.join("\n")}`);
if (failed.length) console.log(`\nfailed: ${failed.join(", ")}`);
process.exit(failed.length ? 1 : 0);
