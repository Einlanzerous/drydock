# A token that can only start a ticket's run (DRY-111, built in DRY-139)

Switchyard can ask this daemon to start an unattended run on a ticket. The
design is DRY-111's plan, revision 5; DRY-139 builds the start, the look-up and
the preview. Reporting the ending, the hand-back and closing sessions are DRY-140.

**No start token should be issued until DRY-140 is released.** Until then every
run would end in Switchyard as `unknown`.

## What holds it together

A run id is written to disk before any other work, and a start is reported
`refused` only once nothing from it is running. So a repeated, lost or
interrupted request never puts two agents on one ticket.

- `run-records.ts` is create-once records and nothing about runs, so DRY-69 can
  use it. Creating is a hard link, which fails if the name exists.
- Starts on one ticket queue. A place under the limit is taken in the same step
  as it is counted, across all tickets.
- Who is already on the ticket is asked twice: before the fetch, and again in the
  same step as the spawn. It counts spawns in progress and other daemons'
  sessions.
- "Stopped" means `confirmedStop()` (DRY-127). When that can't be shown the run
  stays `starting`, the log names the process, and the daemon keeps trying.
- A new session id is chosen and recorded before the spawn, so a restart knows
  what to look for.

## What a stolen token can do

It can't choose a command, argument, path, branch, prompt, owner or permission
mode, and it can't watch, type, answer or stop.

It can start an agent that runs commands unapproved (`auto` asks only when the
CLI or a host `ask` rule says so, DRY-126), on any open ticket with
a review mode that Switchyard has claimed for the run it names, up to the host's
limit. Anyone who can edit such a ticket is steering that agent. DRY-118 (a
container per run) is the stronger answer and is not part of this.

## Where this differs from revision 5

Ashley agreed to the first three on 2026-12-26.

- **Always `auto`**, not the host's unattended mode. The daemon sends
  `--permission-mode auto`, and stops a run whose hooks report another mode. A
  hook with no mode says nothing either way.
- **An unfinished start is settled in the background after a restart**, not
  before the daemon answers. The look-up says `starting` until it is.
- **A start is refused unless Switchyard says the run is claimed** for this
  ticket, by the tracker token's user, with no session on it yet and not ended.
  A tracker with no runs (Jira, fixture) refuses every start.
- **The preview has no `asks` or `permission_timeout_ms`.** A run is always
  `auto` (DRY-96), so neither says anything. This one was not put to Ashley.

Smaller ones, taken from the unapproved revision 6 draft: a record write that
fails after acceptance is kept in memory and retried; a run somebody had taken
over is `started` after a restart, not stopped; a look-up with an id that is not
a UUID is a 400.

## Settings, and the rollout

`DRYDOCK_TICKET_RUN_OWNER`, `DRYDOCK_TICKET_RUNS_MAX` (3; 0 is none) and
`DRYDOCK_TICKET_RUN_CONFIRM_MS` (2 minutes). docs/deploy.md has the order. The
tracker token needs `runs:write` and has to belong to the user named in
Switchyard's `DRYDOCK_AGENT_USER`.

## Left for DRY-140

The record keeps `key`, `session_id`, `consumer` and the worktree for it. A place
under the limit is given back when a start is refused, the session ends or
somebody takes it over; the hand-back will be a fourth way. `signal()` in
`ticket-runs.ts` sees every hook of a run.
