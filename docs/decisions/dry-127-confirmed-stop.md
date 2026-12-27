# A session given up on leaves nothing running (DRY-127)

A supervisor starts the agent before it opens its socket, and an agent that
ignores hang-up outlives it. Three places gave up on a session and deleted its
files without looking for processes: a spawn that timed out, a boot that found
no listener, and a running daemon whose supervisor went away. The caller heard
"nothing started", or "failed", about an agent that was still working.

## The confirmed stop

`confirmedStop(id)` in `daemon/src/supervisor/stop.ts`: find the session's
processes, SIGTERM them, SIGKILL after 2 s, and answer with `gone`, or with why
not and what is left. It removes no files. DRY-139 calls it too.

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

## What bounds it (DRY-143)

The wait for SIGKILL to work (3 s) used to be counted from the start of the
stop. A daemon that stalled past it gave up without having sent SIGKILL, or, on
a first look that ended late, reported survivors with an empty pid list.

- **Counted from the first SIGKILL sent** (or refused), and only a look that
  found something can end the stop as `survivors`, after signalling it. A stall
  makes the answer late by its own length and changes nothing else. With nothing
  to find, two empty looks still settle it.
- **A look that throws is neither empty nor final.** It breaks a run of empty
  looks, signals nothing further and is tried again. Looks still failing 3 s
  after the first failure, and 3 s past when SIGKILL was due or sent, end the
  stop as `could not check`. The first failure of a stop is logged.
- **`detail` carries the elapsed time and the count of failed looks**, so a log
  tells a stall from looks that threw.
- **Bounded either way.** A process that cannot be signalled, one seen only now
  and then, ever new ones and looks that keep failing all end in an answer.

`supervisorPids`, which the boot paths call on their own, does not retry. A
throw there skips that session with its files kept, for the next boot.

### Two failures whose cause is not established

The harness failed twice on the host under load, once each:

- 86 passed, 1 failed: `the next boot that can: index files gone — ended json
  log sock tools`. Every process of the session was gone.
- 83 passed, 4 failed: `never listened: supervisor gone`, `agent gone`, `what
  the agent started is gone — supervisor agent child detached bare`, `index
  files gone — json log`. `not adopted` passed.

Neither reproduced in 28 further host runs, or in runs in containers. Both look
like a stop answering `gone: false` early, and two candidates fit: the clock
give-up above, or one `/proc` read throwing. Neither has been observed causing
it. The DRY-143 changes remove both from inside `confirmedStop`. They do not
rule out a throw from `supervisorPids` (which would leave the second shape), or
a cause nobody has thought of. A repeat now prints the daemon's lines.

## The callers

| where | what happens now |
|---|---|
| a spawn that fails after launching | marked `killedAt`, stopped, files removed only when gone. Otherwise the error says so and names the pids |
| boot: supervisor running, never listened | waited for (`DRYDOCK_SPAWN_READY_MS`, 15 s), adopted if it opens, else stopped |
| boot: supervisor running, **had** listened | left alone, files and all, with an error in the log |
| boot: no supervisor, no exit record | whatever it left is stopped, then the files go |
| daemon up: connection lost for good, no exit record | stopped, **then** reported over |
| daemon up: connection lost for good, exit record | it ended by itself: nothing is stopped |
| boot: `<id>.ended` | never adopted or announced; stopped if it now can be |

"Had listened" is the `listening` line in `<id>.log`. Such a session finished
starting and somebody may be relying on it; only its socket is gone.

## A supervisor lost while the daemon is up

`SupervisorLink.recover` gets here when the supervisor is gone, or when its five
reconnects are used up. The stop runs before the exit is passed on, so no
handoff, comment, history entry or `done` goes out, and no ticket is freed,
while the agent runs. The session is listed as running until then.

- **A running but unreachable supervisor is stopped here, and left at boot.**
  Here the daemon is about to declare the session over, and must not leave it
  working. At boot nothing has been declared: the files stay, the session still
  counts as occupying its worktree, and a person can decide.
- **A stop that is not confirmed still ends the session as failed.** The pids
  are logged, the index files stay, and an empty `<id>.ended` is written beside
  them so the next boot finishes the stop without a second handoff, comment or
  history entry. A marker file, because `SessionMeta` cannot take a new field
  without a protocol bump.
- **A shutdown during the stop announces nothing.** The files are still there,
  and boot treats it as any vanished supervisor, which also announces nothing.
- **A kill pressed during the stop** ends it once, as `stopped`.

## Known limits

- A daemon older than this one ignores `<id>.ended`.
- A daemon that cannot dial a healthy supervisor five times over (out of file
  descriptors, say) now stops its agent as well as reporting it over.
- A process that dropped `DRYDOCK_SESSION_ID` and was orphaned before the stop
  began cannot be found.
- Everything carrying the id goes, including a server the agent left running,
  or a second daemon started from the session (not that daemon's sessions).
  Only after a failed spawn or a lost supervisor, never after a normal exit.
- A session adopted after the wait never gets its opening input: the daemon that
  was going to type it is gone, as with any restart just after a spawn.
- A boot can now take up to the wait plus the stop before the port opens.

## Verify

`scripts/verify/confirmed-stop.mts`; see the README there.
