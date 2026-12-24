# Reporting presence to Switchyard (DRY-107)

Each agent session on a ticket tells the tracker whether it is working, waiting or
done, and says so again every minute. Switchyard shows who is on a ticket from it.
The contract is Switchyard's (SWY-624, its `docs/agents.md` § Reporting presence);
`daemon/src/presence.ts` is this end of it.

| on the session | reported |
|---|---|
| spawn, adoption after a restart, a reply sent, a gate answered, a tool call | `working` |
| a gate is open, or was handed back to the CLI's own prompt | `waiting` / `permission` |
| the Stop hook | `waiting` / `turn` |
| exit or kill, also one found at boot | `done` |

It is a tracker capability. Jira and the fixture do not have it and are never asked.
Sessions with no ticket, plain shells and a workspace's zsh say nothing.

## Traps

1. **`idle` is not "waiting".** `idle` is the pane's glow, and any byte from a client
   puts it out. xterm reports focus as input, so opening a finished session would
   have reported it as working, with no second Stop to correct that. `waitingOn` is
   separate and ends when Return is pressed, a tool runs or a gate opens.
2. **`waitingOn` has to survive a restart**, or every waiting session comes back as
   working. It is saved in the session's tool-history file: `SessionMeta` would need
   a `PROTOCOL_VERSION` bump.
3. **The `done` waits for the run-end comment to settle.** `ending_commented` hides
   Switchyard's own line about the ending. Sent on hope, a comment that then failed
   would leave the ending announced nowhere.
4. **Two paths end a session without `onExit`**, both in `reclaim`: ended while the
   daemon was down, and the same with its handoff already written. The second
   returns early and was nearly missed.
5. **Presence is not recorded by `watchTracker`.** A token without `presence:write`
   gets a 403 for every session while everything else works, which would have
   turned `/healthz` degraded.
6. **Only `done` is retried** (ten minutes). A lost `working` or `waiting` is put
   right by the next beat, and a retry could land after a newer state.

7. **A run that commented when it handed back its turn commented again if it ended
   after a restart.** `runs.ts` remembers that in memory only. The saved
   `outcomeCommented` now covers it. It says whether the *last* comment landed: a
   failure whose comment was lost is not covered by an earlier one.

## Known limits

- Interrupting a turn with Esc runs no Stop hook, so it reads as working until
  the next turn ends. The desk has the same gap.
- A supervisor that vanished (a killed host) sends no `done`. Switchyard calls the
  session silent after three minutes.
- A session that ends in the moment the daemon boots can be skipped until the next
  boot, `done` included (DRY-125).
- A `done` still being retried when the daemon stops is lost, with the same result.

## Verify

`scripts/verify/presence.mts`; see the README there.
