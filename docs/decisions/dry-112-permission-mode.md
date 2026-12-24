# `manual` names its mode (DRY-112)

`manual` was passed to the CLI as no `--permission-mode` flag, on the measurement
that a bare `claude` asked first. That stopped being true: an interactive session
with no mode set now starts in `auto`. The hook then reported `auto`, and the
daemon allowed the call because of it. A run labelled `manual` never asked.

## What sets the default

The flag, else `permissions.defaultMode` in a settings file, else the CLI's
built-in default. On the host where this was found no settings file set a
`defaultMode`: it is the built-in one, `auto` for interactive sessions since
2.1.284 (`claude -p` still starts in `default`, so a probe with `-p` does not show
the bug).

## What was decided

- **The flag is always sent, spelled `default`.** 2.1.200 added `manual` as an
  alias; `default` is what every version accepts, and what hooks report. 2.1.345
  and 2.1.357 take it although `--help` no longer lists it.
- **This changes supervised sessions too.** A `claude` opened from the palette
  with no mode is `manual`, as the API always said, and now asks.
- **A caller's `args` still come after**, so their own flag wins.
- **A different reported mode is logged, once per mode, not overridden.** The
  hook says what the CLI is really doing, and a person can change mode in the
  terminal. Gating anyway would ask them about something they just turned off.

## What this does not cover

- The rail still labels the run by the mode it was started with. Showing a change
  there is UI work and needs a design.
- A mode changed by something other than the host default (a person, or a
  project's agent definition with its own `permissionMode`) is still honoured.
- The host's `permissions.allow` rules are unaffected. A Drydock gate is raised
  by `PreToolUse` regardless.
- `mcp__*` tools are not in the gate's matcher (DRY-113), so in `default` mode one
  that is not already allowed can prompt in the terminal instead.
- Sessions already running keep the command line they were started with.

## Verify

`scripts/verify/permission-mode.mts`, and one real run: see the README rig there.
