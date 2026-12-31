# What a session gets of the daemon's environment (DRY-147)

Every session used to start with the whole of the daemon's environment: the
tracker token, the database URL and the sign-in password. One `env` put them in
the terminal and the agent's transcript, and a test daemon started inside a
session came up on production's database. `supervisor/session-env.ts` now decides.

1. **It is a list of what goes in, not of what stays out.** Removing `DRYDOCK_*`
   would have covered today's settings, but `env.ts` loads every line of the
   `.env` whatever its name, and `pg` reads `PGPASSWORD`. Nothing the daemon
   doesn't recognise as useful to a session is passed on. `DRYDOCK_*` is refused
   separately and can't be let back in.
2. **The cost of a list is a variable somebody needed.** The session's log
   (`<sessions dir>/<id>.log`) names each one kept out, and
   `DRYDOCK_SESSION_ENV` passes more on, as names, `PREFIX_*` or `*`. Production
   runs under systemd with little in its environment, so this shows mostly on a
   dev daemon started from a full shell; a `shell` session reads its own startup
   files again anyway.
3. **The cloud sign-ins are on the list** (`AWS_*`, `GOOGLE_*` and so on), since
   Claude Code signs in through them, and so are `GH_*` and `GITHUB_TOKEN`. The
   daemon uses none of them itself.
4. **The supervisor keeps the full environment**, because it reads the same
   config as the daemon. So `/proc/<supervisor>/environ` still holds the secrets,
   and so does `.env`: a session runs as the same user and can read both. This
   stops accidents. A boundary is DRY-118.
5. **What a session's hooks and the confirmed stop read is what the daemon adds**
   (`DRYDOCK_SESSION_ID`, `_SESSION_KEY`, `_DAEMON_URL`), and that is applied
   after the filter.
6. **A running session keeps what it started with.** Only new ones are clean, so
   the `verify` skill's `env -u` sweep stays until the old ones are gone.

Harness: `scripts/verify/session-env.mts`.
