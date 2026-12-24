# Which database errors start the cooldown (DRY-116)

`guard` in `daemon/src/state/postgres.ts` counted every rejection as an outage,
so a taken account name refused every store call and login for 10 to 30 seconds.

1. **The list names what does not cool** (SQLSTATE classes 22, 23, 40, 54).
   Everything else cools, including errors with no SQLSTATE and classes nobody
   here has thought about. Adding a class means arguing that the database is
   healthy when it raises it.
2. **Class 42 cools.** It reads like a bad query, but every query here is
   written by us and parameterised, so in practice it is a missing table, a
   missing column or a revoked grant: the database is not usable.
3. **A migration failure cools whatever its code.** `ensureReady` is caught
   apart from the operation, because a migration can fail with 23505 (a new
   unique index over duplicate rows) and no later request gets past it.
4. **A rejected statement clears the cooldown state**, as a success does: the
   database answered. It also resets the backoff.
5. **It was reachable without signing in.** Postgres refuses a NUL byte in text
   (22021), so a login whose name held one started the cooldown. Repeating it
   kept everybody else from signing in.

Harness: `scripts/verify/store-errors.mts`.

Not changed: the caller who sends a NUL byte still gets a 503 ("accounts are
unreachable" on login, `state store: …` on a saved desk). Only the effect on
everyone else is gone.
