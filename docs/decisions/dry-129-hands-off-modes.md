# Under `auto` and `dontAsk` the hook answers nothing (DRY-129)

`PreToolUse` used to answer `allow` in every hands-off mode, on the belief that
the CLI ran the tool whatever came back. It doesn't: an `allow` from a
settings-file hook skips `auto`'s classifier, and runs what `dontAsk` refuses.
Measured on 2.1.345 with a harmless command (`touch`, and an `autoMode.hard_deny`
rule of the test's own for `auto`): blocked or refused with no hook and with a
hook answering `{}`, run with a hook answering `allow`.

| mode | `PreToolUse` answers | history row |
|---|---|---|
| `bypassPermissions` | allow | `approved` by `mode` |
| `auto`, `dontAsk` | `{}` | `ungated`; `denied` by `mode` once `auto` blocks it |

`isHandsOff` (`config.ts`) is the one test for "nobody is asked". `dontAsk` has
no hook for a refusal, so its refused calls stay `ungated`.

## `auto` can now raise gates

After 3 blocks in a row (or 20 in all) the CLI asks, and so it does for a
critical-path `rm`. Both arrive on `PermissionRequest` and raise a gate. Measured
in an interactive session:

| | what reports the end | the gate |
|---|---|---|
| repeated blocks, allowed in Drydock | the call runs | answered |
| repeated blocks, 2 min countdown expires | `PermissionDenied` | closes |
| critical-path `rmdir`, allowed in Drydock | the call runs | answered |
| critical-path `rmdir`, countdown expires | **only `PostToolBatch`** | closes |

Without that last hook the gate stays up with its `curl` still waiting, and fails
an unattended run when it times out. The CLI's docs say it can ignore a hook's
allow for a critical path under `auto`; on 2.1.358 it honoured Drydock's.

## Traps

1. **Do not answer `allow` to "tidy up" the empty body.** It is the whole fix.
2. **A row is `approved` only when this daemon said so.** Under `auto` the CLI
   has not decided when the row is written, and may never say.
3. **For a listed call, `PostToolBatch` closes by `tool_use_id`**
   (`callFinished`), so it can't close another call's gate. A call with no row (a
   supervised session's allowed MCP call or `Read`) is matched on tool and input,
   and can close an identical call's gate, a subagent's included: the limit
   `dry-113-mcp-gates.md` records for `PostToolUse`. The CLI's dialog stays up.

## What it does not cover

- An agent already running keeps its settings file. It gets the `{}` answer, but
  has no `PermissionDenied` or `PostToolBatch` hook: blocked rows stay `ungated`,
  and a countdown's gate stays open until it times out.
- Ten responses in a row with no verdict end the turn. That could not be
  provoked safely, so which hook fires then is unknown.
- The rail's card title still says `never asks (auto)` (`RunRail.vue`).

## Verify

`scripts/verify/hands-off.mts`; see the README rig.
