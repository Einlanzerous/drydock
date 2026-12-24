# A session's tool calls, and its model (DRY-110)

`GET /api/sessions/:id/tools` lists a session's last 50 calls, newest first. A
`tool-call` event on `/api/events` carries each new or changed row.
`SessionInfo.model` is the model the CLI last named. Data only: Switchyard draws
it (frame 05 "Agent run"). The diff in that frame is DRY-7; the read-only
token's access to this route is DRY-106.

## What was decided

- **Its own route**, guarded `see` like `/transcript`, so a narrow credential can
  be allowed exactly this.
- **Rows are built by naming what may be shown**, not by masking a command. A
  Bash row is the program, a subcommand for tools that have one, and short or
  valueless flags. WebFetch is the host. Grep, Glob and WebSearch have no target:
  the pattern or query is the whole input. An unknown tool has none. The shape masks in `tool-history.ts` are the second line, not the first.
- **`approved` only ever means this daemon said allow**, and `decidedBy` says who
  (`user`, `mode`, `always-allow`; `timeout` only denies). A supervised gate that
  times out is `unanswered`: the CLI asks in its own TUI and the daemon never
  hears the answer. Same for a gate open when the session or daemon ended.
- **One row per `tool_use_id`**, so a hook that retries across a restart moves
  the row it already made back to `waiting`.
- **A sidecar, `<id>.tools`**, not `SessionMeta`, and no `PROTOCOL_VERSION` bump.
  The suffix must not end in `.json`: every daemon, older ones included, reads
  each `*.json` there as a session.
- **The model comes from hook payloads only**, never from `--model`, which is an
  alias that `/model` overrides. A payload with `agent_id` is a subagent's and is
  ignored. The Stop hook now sends its payload for this.

## What it does not tell you

- **A supervised session lists gated calls only** (`coverage: "gated"`). Its
  reads are not listed, on purpose: that takes a `curl` before each one
  (hooks.ts). `reported` (autonomous) adds the report hook's tools. MCP tools
  (DRY-113) and every other tool (DRY-119) are listed when they prompt; an
  allowed MCP call only under `reported`.
- **Its model can be absent at first.** On Claude Code 2.1.357 an interactive
  `SessionStart` carried `model` and a `-p` one did not, and the field is
  documented as optional. `PreToolUse` and `Stop` carry it either way.
- **`approved` is not "ran"**: the CLI's own deny rules can still refuse it.
- **Some free text can still carry a secret with no recognisable shape**: a
  subagent description, a file name.

## Traps

1. **`activity` is not safe to widen on the strength of this.** It is still the
   first 80 characters of a Bash command and a WebFetch URL whole, on
   `SessionInfo`, for anyone who may see the session.
2. **Before DRY-114 a throwaway daemon rewrote the CLI settings files in
   `os.tmpdir()`**, which the live daemons shared. The harness still gives its
   daemons their own `TMPDIR`, for the older builds it runs.
3. **A rollback leaves `<id>.tools` behind**: an older `forget()` doesn't know it.

## Verify

`scripts/verify/tool-history.mts`; see the README rig there.
