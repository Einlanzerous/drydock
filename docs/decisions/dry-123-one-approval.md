# One approval for a call the CLI asks about twice (DRY-123)

The CLI applies the user's `permissions.ask` rules whatever `PreToolUse` returns.
A `Bash` call matching one was approved in Drydock and then asked about again in
the terminal, with no gate, timeout or handoff. Reproduced on 2.1.345 and 2.1.358.

`PermissionRequest` now matches the gated tools too, and the daemon answers it
from what `PreToolUse` was told (`approvals.ts`):

| `PreToolUse` was answered | the CLI's prompt gets |
|---|---|
| a person's allow, or always-allow | allow, once |
| the permission mode (`acceptEdits`, `auto`, `bypassPermissions`) | a gate: nobody was asked |
| a supervised timeout | nothing: the CLI's dialog has it |
| deny, or an unattended timeout | a gate, if it asks at all |

Under `dontAsk` the hook still answers nothing. Since DRY-129 `PreToolUse` answers
nothing under `auto` either; the row for the mode holds (`dry-129-hands-off-modes.md`).

## `Monitor`

The CLI runs a `Bash` matcher for `Monitor` and reports the call as `Bash`, with
only `command` and `description`. Listing `Monitor` in the matcher makes it
report `Monitor` with the whole input, the same one `PermissionRequest` carries.
So it takes one approval, and the gate holds `persistent` and the timeout: a pane's
prompt prints them, and the rail's panel shows them beside the command (DRY-126).
Measured on 2.1.345 and 2.1.358; an anchored `^Bash$` matcher does not help.

## Traps

1. **No `tool_use_id` on `PermissionRequest`.** A call is its tool, exact input
   and `agent_id`. Do not loosen any of the three.
2. **Most approvals are never used**, because most calls don't prompt. One is
   dropped when its call finishes, when the turn ends, and when a `PreToolUse`
   arrives for an identical call. A `tool_use_id` keeps one of two identical
   calls finishing from dropping the other's.
3. **One entry per call, never a count.** Of two identical calls at once, the
   second prompt raises a gate. That is the safe way to be wrong.
4. **Memory only.** A restart between the two hooks costs a second gate. Do not
   persist it without also persisting what drops it.
5. **A subagent runs on after the main agent's `Stop`**, which drops its unused
   approvals too. The worst case is another gate.

## What it does not cover

- An agent already running keeps its settings file: its `ask` calls still go to
  the terminal, and its `Monitor` calls still raise two gates.
- A `PreToolUse` hook of the user's own that answers "ask" is satisfied by the
  same approval.
- Of two identical calls at once, the gate raised for the second prompt has no
  `tool_use_id`: it can get a row of its own, and answered in the terminal it
  stays up until it times out.

## Verify

`scripts/verify/mcp-gate.mts`, sections 4 and 16-19; see the README rig there.
