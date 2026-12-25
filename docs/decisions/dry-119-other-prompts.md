# Gating every other tool that prompts (DRY-119)

DRY-113 gated MCP tools on `PermissionRequest`. The same hook now takes every
tool the PreToolUse gate leaves out (and since DRY-123 the gated ones too), because the CLI runs it for all of them when
it is about to ask. Read `dry-113-mcp-gates.md` first: how the hook behaves beside
the CLI's own dialog is there, and all of it applies.

Measured on Claude Code 2.1.358 in `manual` mode:

| tool | prompts | a plain allow from the hook |
|---|---|---|
| `WebSearch` | yes | works |
| `Read` outside the working directory | yes | works |
| `ExitPlanMode` | yes | **ignored**, unless it sends the input back as `updatedInput` |
| `AskUserQuestion` | yes | **ignored**, unless `updatedInput` carries the answers |
| `Skill`, `EnterPlanMode`, `ToolSearch` | no | |

## Traps

1. **The matcher is "not these", not a list.** A list has to be extended every
   time the CLI gains a tool, and forgetting leaves a run stuck in a terminal
   nobody sees. The lookahead needs its inner `$`, or it also skips `BashOutput`.
2. **`AskUserQuestion` stays out.** Approving it would close the card and leave
   the question up. It needs a way to pick an option (DRY-122).
3. **An approved plan goes back to `manual`**, so the calls that carry it out are
   gated as usual.
4. **A finished plan reports an empty input.** `callFinished` matches gates by
   input, so for `ExitPlanMode` it goes by the name alone. Otherwise a plan
   approved in the terminal keeps its gate, and an unattended run is failed for it.
5. **`Monitor` passes a `Bash` matcher**, under the name `Bash`. It is listed
   beside it, and a gated tool's approval now answers the prompt that follows
   (`dry-123-one-approval.md`).

## Cost

`PostToolUse` now runs a `curl` after every read and search, and since DRY-123
after every gated call, in supervised sessions too: about 8 ms a call. It is how a gate answered "Yes" in the terminal
gets closed. The hook *before* each read is still for unattended runs only.

## Verify

`scripts/verify/mcp-gate.mts`, sections 4 and 11-15; see the README rig there.
