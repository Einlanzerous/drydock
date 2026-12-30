# Under `acceptEdits` the CLI decides an edit (DRY-141)

`PreToolUse` answered `allow` to every file edit under `acceptEdits`. The CLI
accepts an edit by itself only inside the working directory and asks about the
rest, and the `allow` skipped that question: a `Write` outside it just ran. Same
kind of hole as `dry-129-hands-off-modes.md`, and the same fix: answer `{}`.

`EDIT_TOOLS` (`server.ts`) now means "not gated up front, not answered either".
If the CLI asks, `PermissionRequest` raises the gate, on the call's own row.

| the edit | the CLI | Drydock | row |
|---|---|---|---|
| inside the working directory | runs it | nothing | `ungated` |
| outside it | asks | one gate | `waiting`, then as answered |
| `.git`, `.claude/settings.local.json` | asks | one gate | the same |

Measured with `claude -p` on 2.1.345 and 2.1.358, for `Write`, `Edit` and
`NotebookEdit`, with the hooks and without. `MultiEdit` is only tried against the
hooks. Allowing the gate in Drydock ran each of them.

Protected paths were **not** affected before: the CLI asked about them whatever
`PreToolUse` answered, and the gate already came up through `PermissionRequest`.
Only paths outside the working directory were skipped.

## Traps

1. **`ungated`, not `approved`, inside the directory too.** When the row is
   written the CLI has not decided, and the daemon cannot tell which side of the
   line a path falls on. Do not work that out here: the CLI's idea of its working
   directory includes `additionalDirectories` and its protected list.
2. **The `mode` pre-answer stays.** It is what makes the CLI's question raise a
   gate on the same row (`dry-123-one-approval.md`).
3. **`claude` will not open interactively in a directory it does not trust**, so
   the harness uses `-p`, which runs `PermissionRequest` hooks too.

## What this changes for a run

- An unattended `acceptEdits` run that writes outside its worktree now stops at a
  gate, and is failed if nobody answers (DRY-96).
- "Always allow Write" on such a gate covers later ones, as in `manual`.

## What it does not cover

- The interactive dialog beside the gate was not tried here; how the two settle
  is in `dry-113-mcp-gates.md`.
- An agent already running keeps its settings file. One started before DRY-123
  has no `PermissionRequest` hook for edits, so its question is in the terminal
  with no gate.
- The shell still words `acceptEdits` as "edit freely". Changing it needs a
  design (DRY-126).

## Verify

`scripts/verify/accept-edits.mts`; see the README rig.
