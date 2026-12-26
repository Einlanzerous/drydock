# A session given up on leaves nothing running (DRY-127)

A supervisor starts the agent before it opens its socket. Both places that gave
up on a session without one (a spawn that timed out, and a boot that found no
listener) deleted its files and left the processes, so the caller heard "nothing
started" about an agent that was running.

## The confirmed stop

`confirmedStop(id)` in `daemon/src/supervisor/stop.ts`: find the session's
processes, SIGTERM them, SIGKILL after 2 s, and answer within 5 s with `gone`,
or with why not and what is left. It removes no files. DRY-139 calls it too.

A process is the session's if it is the supervisor whose command line names
`<id>.json`, or if walking up from it the first thing to name a session names
this one: a supervisor's command line, or `DRYDOCK_SESSION_ID`.

- **The environment finds the orphan.** An agent that ignores hang-up outlives a
  killed supervisor, and its own command line has no id.
- **Command lines are asked first** because supervisors inherit their daemon's
  environment. A daemon started inside a session carries that session's id, and
  so do its supervisors. They, and what runs under them, are left alone.
- **A pid is checked against its start time** right before each signal.
- **It refuses** an id that is not a UUID, the session this daemon itself runs
  in, and a session whose supervisor records into another sessions directory (a
  copied index must not reach the original's agents).
- **No `/proc`, no verdict** (`unsupported_host`). There the callers do what they
  did before, plus a SIGKILL to the supervisor they launched.

## The two callers

| where | what happens now |
|---|---|
| a spawn that fails after launching | marked `killedAt`, stopped, files removed only when gone. Otherwise the error says so and names the pids |
| boot: supervisor running, never listened | waited for (`DRYDOCK_SPAWN_READY_MS`, 15 s), adopted if it opens, else stopped |
| boot: supervisor running, **had** listened | left alone, files and all, with an error in the log |
| boot: no supervisor, no exit record | whatever it left is stopped, then the files go |

"Had listened" is the `listening` line in `<id>.log`. Such a session finished
starting and somebody may be relying on it; only its socket is gone.

## Known limits

- A process that dropped `DRYDOCK_SESSION_ID` and was orphaned before the stop
  began cannot be found.
- Everything carrying the id goes, including a server the agent left running,
  or a second daemon started from the session (not that daemon's sessions).
  Only after a failed spawn or a vanished supervisor, never after a normal exit.
- A session adopted after the wait never gets its opening input: the daemon that
  was going to type it is gone, as with any restart just after a spawn.
- A boot can now take up to the wait plus the stop before the port opens.

## Verify

`scripts/verify/confirmed-stop.mts`; see the README there.
