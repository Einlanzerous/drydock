# What the shell says a mode does, and a Monitor gate (DRY-126)

The design was waived for this wording and the one new line, nothing else.

## Which modes can raise a gate

| mode | a gate is raised for |
|---|---|
| `manual` | every gated tool |
| `acceptEdits` | the same, except file edits inside the working directory (`dry-141-accept-edits.md`) |
| `auto` | an `ask` rule, repeated blocks, a critical-path `rm` and other calls the CLI insists on |
| `bypassPermissions` | an `ask` rule, and the calls the CLI always prompts for |
| `dontAsk` | nothing: the CLI refuses what no rule allows |

So only `dontAsk` may be described as never asking. This holds for the picker
and its title, the run button's title, the Auto checkbox's title, the rail's
tooltip and the handoff's permission-mode line.

## The Monitor line

`GatePanel.vue` adds one line under the command for `Monitor` alone. The input is
the model's, so either field may be missing or hold anything; an odd value is
shown, cut at 40 characters, rather than read as yes or no. The CLI ignores
`timeout_ms` when `persistent` is true, and the line says so. It is amber unless
the watch is known not to be persistent.

## Traps

1. **The in-pane prompt is not this panel.** `PermissionPrompt.vue` sits over a
   live terminal and was not changed.
2. **Chromium draws no native tooltip under automation.** Firefox, headed under
   `xvfb-run`, does, and an X screen grab shows it.

## Verify

`scripts/verify/unattended-panel.mts`, section 8, and the handoff lines in
`unattended-gates.mts`.
