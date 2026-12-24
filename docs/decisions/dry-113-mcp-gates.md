# Gating MCP tool calls (DRY-113)

MCP tools (`mcp__server__tool`) matched neither Drydock hook. Reproduced on
Claude Code 2.1.345: an unattended run in `manual` mode sat at the CLI's own
"Do you want to proceed?" with no gate, no timeout and no handoff.

## The hook is PermissionRequest, not PreToolUse

PreToolUse fires whether or not a call would prompt, and nothing in its payload
says which. `PermissionRequest` runs only when the CLI is about to ask, so the
allow rules stay the CLI's business and Drydock never asks about a call they
cover. Its matcher was `^mcp__`, and since DRY-119 is every tool the PreToolUse
gate leaves out.

Measured on 2.1.345, and everything below follows from it:

- **The hook runs beside the CLI's dialog**, not before it. Whichever answers
  first wins.
- **"No" or Esc in the terminal kills the hook** (the connection closes).
- **"Yes" in the terminal does not.** The tool runs and the hook stays open.
  `PostToolUse` and `PostToolUseFailure` close that gate. Without them an
  unattended run someone had answered would still time out and be killed.
- **The payload has no `tool_use_id`.** An unattended run reports the call first
  (PreToolUse), so the gate takes over that row by a digest of the input.

A gate settled this way is recorded `unanswered`: Drydock decided nothing.

## Traps

1. **`dontAsk` runs the hook too**, when the CLI is about to refuse. Returning
   `allow` there, as the PreToolUse route does for hands-off modes, would grant
   what the user's mode withholds. It returns nothing.
2. **The hook must outlast the gate.** A closed connection is read as "the CLI
   gave up", and that clears the gate's timer. So the unattended hook lives a
   day, not the gate's timeout: the CLI counts from the first POST, while a
   restarted daemon starts the timer again.
3. **Any regex character makes a whole matcher a regex, unanchored.** `Task`
   then matches `TaskCreate`, hence a separate entry for `^mcp__`.

## What it does not cover

- A supervised session has no `tool_use_id` for its gate, so of two identical
  calls, one finishing can close the other's card. The CLI's dialog stays.
- A CLI started before this has the old settings and is not gated for MCP.
- While a gate is open the CLI's dialog is up too, so typing into the terminal
  answers it.
- A tool still running after someone answered "Yes" keeps its card until it
  finishes. If that outlasts the unattended timeout, the run is failed.
- A multiple-choice question still goes to the terminal (DRY-122).
- So does a `Bash` call, or any other in `GATED_TOOLS`, that matches an `ask` rule:
  the CLI asks again after Drydock's approval (DRY-123).

## Verify

`scripts/verify/mcp-gate.mts`; see the README rig there.
