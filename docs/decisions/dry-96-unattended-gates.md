# An unattended run in a mode that asks takes a confirmation (DRY-96)

Under `manual` (the default) and `acceptEdits`, `Bash` raises a gate. An
unattended run that nobody answers fails an hour later, although it did what it
was told. The launch now says so.

`POST /api/sessions` refuses `autonomous` + `claude` + a mode that asks with 422
`mode_asks` (`permissionMode`, `timeoutMs`), before any worktree is made, unless
the body has `acceptGates: true`. The field is ignored on every other launch.

## Rulings (plan revision 6)

1. Refuse unless the launcher confirms. No `allowTools`: a tool cannot be
   pre-allowed at launch.
2. A run started from Switchyard always runs in `auto`, whatever the host's
   default. That is built in DRY-139, not here.
3. The "waiting on something" state is built with DRY-46; the rule is in a
   comment there.
4. No Drydock design exists. It is waived for one sentence, a second press and a
   busy look in the panel.

## The launch mode

`launchPermissionMode` (`config.ts`) is the request's mode or the host default,
and then the caller's own `args`. Checked against Claude Code **2.1.358**, on the
mode its hooks report:

| args after the daemon's `--permission-mode` | reported |
|---|---|
| `--permission-mode x` or `=x`, repeated | the last one |
| `--dangerously-skip-permissions`, before or after | `bypassPermissions` |
| `--allow-dangerously-skip-permissions` | unchanged |

The test is `isHandsOff`, the gate route's own, so launch and gate agree.

It is decided from the mode, never from the prompt: the daemon cannot tell
whether a prompt waits without matching its words, and the run gates at its first
`Bash` call either way.

## The handoff

Names the launch mode, whether it asks, and the last mode the CLI reported if
that differs. The reported one is kept in the tool-history file, so it survives a
restart and `SessionMeta` is unchanged. A subagent's mode is not recorded.

## Not covered

A run launched hands-off can still gate, and can still fail unwarned: an `ask`
rule matches, `auto`'s check has blocked repeatedly, `auto` is unavailable and
the CLI falls back to asking, or somebody changes the mode in the terminal. So
can a settings file that disables bypass mode. `args` that hide a flag as another
option's value are read as the flag.

## Traps

1. **A new hands-off mode goes in two places**: `HANDS_OFF_MODES` in `config.ts`
   and `HANDS_OFF` in `TicketDetail.vue`. The panel's copy only decides when to
   warn; the daemon still refuses.
2. **A browser tab still running the old shell has these launches refused** and
   loses the typed prompt. Reload after the upgrade.
3. **A held Enter is a stream of clicks with `detail` 0**, so the double-click
   guard doesn't see it. The button drops repeated Enter keydowns. Space clicks
   once, on release.
