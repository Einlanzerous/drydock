# Hook settings files per daemon (DRY-114)

Every daemon wrote the two `--settings` files to `os.tmpdir()` under the same
names, so a throwaway testing a hooks change handed its hooks to the next agent
prod started. They now live in `<sessions dir>/hooks/`, per port like the index.

## What keeps running agents working

- **The old shared files are never touched again**: not moved, not deleted, not
  cleaned up. An agent started before the upgrade holds that path.
- **The new paths are stable**, so a restart rewrites the same two files.
- **The basenames are unchanged.** `toolCoverage` (session.ts) compares them.

Measured on Claude Code 2.1.345: the CLI reads a `--settings` file once, at
startup. Emptying or deleting it under a running agent did not stop its gates.
So `/tmp` cleanup of the old files, which nothing refreshes now, costs a running
agent nothing. Nothing here depends on that staying true: no file is removed.

## Rolling back

The old daemon writes the shared files again, as it always did, and leaves
`hooks/` alone. Agents started by the new daemon keep the hooks they were given,
post them to whatever answers on the port, and keep their coverage. A route the
old daemon lacks answers 404, which the CLI reads as no decision.

## A sessions dir that cannot be written

The write is logged, not thrown. It runs at import, and throwing stopped the
daemon from booting on the very fault DRY-48 makes it report. No agent starts
without hooks meanwhile: `claude` exits with `Settings file not found`.

## Traps

1. **Not directly in the sessions dir.** Every daemon reads each `*.json` there
   as a session, older ones included.
2. **Moving `DRYDOCK_SESSIONS_DIR` moves these too**, along with the index that
   is the only way to find the agents using them.
3. **A build from before this still writes the shared files.** Give one a
   private `TMPDIR` (the verify skill).

## Verify

`scripts/verify/hook-settings.mts`; see the README rig there.
