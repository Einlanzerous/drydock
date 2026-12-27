# Saying how a ticket run ended, and closing its session (DRY-140)

The design is DRY-111's plan, revision 5, "Reporting back" and "Run records",
plus the comments on DRY-140. `daemon/src/ticket-run-endings.ts` is everything
after `started`; `ticket-runs.ts` is everything before.

## What is sent

`PATCH /v1/runs/{id}` with the session, host, branch and the CLI's own session
id, again if that id changes. Then `POST /v1/runs/{id}/end`, once, with
`finished`, `failed` (with a reason) or `stopped`. The tracker takes nothing
after an ending, so the session goes first and one request is in flight per run.

- The run's record is written before the tracker is told or the session is
  touched. A restart loses nothing and decides nothing twice.
- A request that gets no answer is sent again, with pauses doubling to ten
  minutes, for as long as the record is kept (seven days from the ending).
- 400, 403, 404 and 422 are final. A 409 is final only as `run_ended`.
- The session's `done` presence report waits for the ending, ten minutes at
  most. `done` on a run that is still open ends it as `unknown`.
- A start refused as `run_not_claimed` sends no ending: the run belongs to
  another host or ticket, or is over. Every other refusal is `failed`.

## When a turn counts

A `Stop` (or `StopFailure`) counts once there has been no hook and no terminal
output for 10 seconds, so that a repo's own Stop hook can send the agent back to
work. If the terminal never goes quiet, 15 minutes without a hook is enough.
Revision 5 said two minutes; Ashley agreed to 15, because Claude Code gives a
hook ten minutes by default.

`background_tasks` or `session_crons` on the Stop mean paused, not handed back. A
repeating wake-up counts only for the quiet limit after the first turn ended.

A run nothing has been heard from for two hours (no hook, no output, no typed
line, no open gate) is counted as handed back: `finished` if the last word was
the end of a turn, else `failed`.

## Closing

A handed-back session is closed after 30 minutes, through the confirmed stop
(DRY-127). It is not closed while its terminal has drawn in the last 10 seconds
(the wait starts again), while a gate is open, or after somebody has taken it
over. A submitted line or a resumed agent cancels; half-typed text and a
terminal's focus report do not. Once the close is written down nothing undoes
it: hooks are denied and a take-over is a 409.

A close keeps the run's outcome. History and the handoff say the session was
closed after handing back, not stopped.

**A handed-back session that left something running can stay open about two and a
half hours** (the two-hour quiet limit, then the 30 minutes), and longer if that
something keeps waking the agent. Ashley was not asked about this specifically.

A hand-back frees the run's place under `DRYDOCK_TICKET_RUNS_MAX`; a resumed one
takes it again, so the host can briefly be over the limit.

## Limits

- Closing stops everything carrying the session's id, including a server the
  agent left running on purpose.
- The quiet limit's clock starts again when the daemon does. The 30 minutes does
  not.
- A crash between the tracker accepting an ending and the record being written
  sends the same ending again, which the tracker answers with a 200.
- `StopFailure` is registered for unattended sessions only. A CLI without that
  hook ends such a turn by the quiet limit.

## Settings

`DRYDOCK_TICKET_RUN_LINGER_MS` (30 minutes) and `DRYDOCK_TICKET_RUN_QUIET_MS`
(2 hours): 0 means never. `..._SETTLE_MS` (10s), `..._BUSY_SETTLE_MS` (15
minutes), `..._DONE_HOLD_MS` (10 minutes) and `..._RETRY_MS` (5s) exist mostly
for the harness. `DRYDOCK_PRESENCE_DONE_RETRY_MS` (10 minutes) is how long a lost
`done` is sent again.

`scripts/verify/ticket-run-endings.mts` checks all of this against a stand-in
tracker and a stand-in CLI.
