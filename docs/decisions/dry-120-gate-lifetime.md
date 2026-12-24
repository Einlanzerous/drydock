# A gate lasts as long as something is waiting on it (DRY-120)

An unattended run's gate is held for an hour, but the hook asking for it gave up
after 590 seconds. The CLI then drew its own prompt in a terminal nobody was
watching, the gate stayed on the rail, and an approval after that returned 200 and
reached nobody. The unanswered timeout could not deny the call either; it could
only end the run.

| | the hook waits | the daemon answers by |
|---|---|---|
| supervised | 590s | 300s (`DRYDOCK_PERMISSION_TIMEOUT_MS`) |
| unattended | 24h, or an hour past the gate's timeout if that is longer | 1h (`DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS`) |

If the hook goes away first, the gate closes and a late answer is a 409. That
holds for every gate, and is what an answer token's holder sees too (DRY-109).

## Agents that were already running

A CLI reads its settings once, so an agent started before this keeps the
ten-minute hook until it ends. Its gate now closes at ten minutes instead of
taking answers nobody hears. **The hour still counts**: the CLI is asking in a
terminal that may have nobody at it, and the timeout is the only thing that ends
such a run.

The daemon tells the two hooks apart by a header, `X-Drydock-Outlasts-Gate`. With
it, a hook that goes away means the CLI gave up on the question, because somebody
pressed Esc, and the run is left alone.

Only `/hook/pretooluse` looks for it. Agents started between DRY-113 and this
have a `PermissionRequest` hook that sends no header and already waits a day, so
when that one goes away somebody was there.

## Traps

1. **A day, not the gate's timeout.** The CLI counts from the first POST; a daemon
   that restarts starts the gate's timer again.
2. **Do not drop the header** from a new gate hook. Without it, pressing Esc in an
   unattended run's terminal gets the run failed an hour later.
3. **`DRYDOCK_PERMISSION_TIMEOUT_MS` over 590s** brings the bug's cause back for
   supervised sessions: the CLI falls back to its own prompt first. The gate at
   least closes when it does.

## Verify

`scripts/verify/gate-lifetime.mts`; see the README there.
