// The Claude folder a contained run starts with (DRY-154): first-run screens
// answered, the clone trusted, the daemon's hooks, and the two documents the
// plan names. Nothing is copied from the host user's own `~/.claude`.
import * as fs from "node:fs";
import * as path from "node:path";
import { INSIDE } from "./run-argv.js";

/** Pass to `claude --settings` inside the container. */
export const HOOKS_INSIDE = `${INSIDE.claude}/hooks.json`;

export interface ClaudeSeed {
  /** The contents of the daemon's hook settings file (hooks.ts). */
  hooks: string;
  principles?: string;
  /** The operator's notes for contained runs. */
  notes?: string;
}

/**
 * Write the folder. It is read by a user that is nobody on the host, so it is
 * world-readable whatever the umask: keep it inside a folder that isn't.
 */
export function writeClaudeSeed(dir: string, seed: ClaudeSeed): void {
  const files: Record<string, string | undefined> = {
    // The CLI's own state: onboarding done, and this one folder trusted.
    ".claude.json": JSON.stringify({
      hasCompletedOnboarding: true,
      theme: "dark",
      projects: {
        [INSIDE.repo]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
      },
    }),
    "settings.json": JSON.stringify({
      // The check asks api.anthropic.com, which a run can't reach (DRY-118).
      skipWebFetchPreflight: true,
      disableClaudeAiConnectors: true,
    }),
    "hooks.json": seed.hooks,
    "PRINCIPLES.md": seed.principles,
    // The CLI loads this one for every session.
    "CLAUDE.md": seed.principles
      ? `${seed.notes ?? ""}\n\nThe cross-repo standards are in ${INSIDE.claude}/PRINCIPLES.md.\n`
      : seed.notes,
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o755);
  for (const [name, content] of Object.entries(files)) {
    if (content === undefined) continue;
    const file = path.join(dir, name);
    fs.writeFileSync(file, content, { mode: 0o644 });
    fs.chmodSync(file, 0o644);
  }
}
