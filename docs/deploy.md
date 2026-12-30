# Deploying Drydock (prod) — DRY-19

Prod is deliberately split in two, because the two halves have opposite
constraints:

| component | packaging | why |
|---|---|---|
| **daemon** | systemd **user unit** on the host, from a pinned checkout | it spawns `claude` and `$SHELL` PTYs *as you, on your machine* — agents need your repos, toolchain, dotfiles, and `~/.claude` auth. A container would strip all of that or mount most of the host back in. |
| **shell** | nginx container from GHCR (`ghcr.io/einlanzerous/drydock/shell`) | static Vite build; containerizes trivially. **Nothing auto-updates it** — construct-server pins the image via `DRYDOCK_TAG` and Watchtower has been opt-in since SERV-75, so `deploy.yml` is the only path to prod. |

Prod runs alongside dev on separate ports, so hacking on Drydock can never
kill a prod session (the original point of this ticket):

| | daemon | shell |
|---|---|---|
| dev | `:4317` (`bun run daemon`, `--watch`) | `:5320` (Vite) |
| **prod** | **`:4318`** (systemd, pinned checkout) | **`:5321`** (nginx container) |

## Daemon (host systemd unit)

```sh
deploy/install-prod.sh            # deploy origin/main
deploy/install-prod.sh v0.1.0     # or pin a tag/sha
```

The script maintains a separate checkout at `~/.drydock/prod` (override:
`DRYDOCK_PROD_DIR`), runs `bun install` (postinstall compiles node-pty with
real node-gyp), renders `deploy/drydock-daemon.service` into
`~/.config/systemd/user/`, restarts the unit, and health-checks
`:4318/api/sessions` — treating **401 as a healthy answer**, since that is what
that route correctly tells an anonymous caller once auth is on (DRY-81; before
it, every deploy onto an auth-configured host ended by reporting a failure it
had not caused, and exited 1). Rerun it to deploy a new ref — that's the whole
update story. **A deploy no longer kills the agents that are running** — see
[below](#a-deploy-does-not-kill-the-running-agents-dry-87), which is also where
to look if prod won't start after a reboot.

First run seeds `~/.drydock/prod/.env` from `.env.example` with
`DRYDOCK_PORT=4318`; put the real `DRYDOCK_SWITCHYARD_TOKEN` and any
`DRYDOCK_REPO_PATHS` overrides there. Secrets stay in that gitignored file on
the host — never in an image or the repo.

Workspace state (DRY-28) defaults to `~/.drydock/state-4318.json`, which needs
no extra infrastructure and runs a complete Drydock. For a host you actually
depend on, point `DRYDOCK_DATABASE_URL` at a Postgres in that same `.env` — the
README's two tiers, and this is the tier that side is written for. The daemon
migrates its own schema on first use and treats an unreachable database as
degraded rather than fatal, so adding one cannot turn a database outage into a
daemon that won't start; it recovers on its own, without needing you to bounce a
host full of running agents. Note prod and dev must not share a state file: the
default carries the port for exactly that reason.

Two operational notes if you do point it at a database:

- **`/healthz` now tells a down store from one waiting to retry** —
  `store.cooling` with `retryInMs`, answered immediately instead of holding your
  monitor for the connect timeout. `ok` is still an answer about the daemon,
  which serves sessions perfectly well with a dead store — it comes back
  `status: "degraded"` while that lasts (DRY-48). Poll `/readyz` and read
  `/healthz`: the thin one never waits on the store, so it answers instantly
  through a dead database — but it never REPORTS the store either, so it is the
  probe for "is this daemon serving", not the one that will ever mention
  `store.cooling`. When you want to know about the store, ask the report.
- **Migrations are checksummed.** Editing an already-applied migration file is
  an error rather than a silent divergence, which matters here specifically:
  prod, dev and any throwaway instance can all be pointed at one database. Add a
  new numbered file instead; the store 503s until the edited one is restored,
  and live sessions are unaffected while it does.

One-time, so the unit survives logout/reboot:

```sh
sudo loginctl enable-linger $USER
```

Logs: `journalctl --user -u drydock-daemon -f` for the unit's view, and
`~/.drydock/daemon-4318.log` for the daemon's own (DRY-45) — session and client
lifecycle plus crash traces, one line each, rotating one generation at 8 MiB.
Prefer the file when working out why sessions died: it survives restarts of both
the daemon and journald, and the last line before a gap names the sessions that
went with it. Override with `DRYDOCK_LOG_FILE` in `~/.drydock/prod/.env`.

### Is this daemon suspect? (DRY-48)

```sh
curl -s localhost:4318/healthz | jq '{status, faults, tracker: .tracker.state, store: .store.ok}'
curl -s -o /dev/null -w '%{http_code}\n' localhost:4318/readyz
```

`faults.total` is the one to read after an incident: uncaught exceptions and
unhandled rejections this process has taken and survived. A non-zero count with
`status: "degraded"` is a daemon worth looking at in the log above — and worth
NOT restarting on that basis alone, since it is still holding whoever's agents
were running when it happened. `status` is `down` only when the daemon cannot
enumerate its own sessions (typically the sessions directory has gone or lost
its permissions), which is a case for a human rather than a bounce: restarting a
daemon whose index has vanished abandons the supervisors it was tracking.

The unit is `Restart=always` and an uncaught exception exits by default, so the
usual prod story is a crash, an immediate restart, and every agent reattached
(DRY-57). `DRYDOCK_EXIT_ON_UNCAUGHT=idle` in `~/.drydock/prod/.env` is the
middle posture if even that reconnect is unwelcome: the daemon stays up while it
still holds sessions and exits once it holds none. Note "holds" is the registry,
so a finished run nobody has dismissed keeps it alive — deliberately, since that
card and its scrollback are exactly what a restart would throw away. On a busy
host that can mean it never exits, which is no worse than the `0` posture it
replaces.

### A deploy does not kill the running agents (DRY-87)

It used to, every time. The unit set no `KillMode`, so systemd's default
`control-group` applied and the `systemctl --user restart` at the end of a deploy
SIGTERMed **every process in the unit's cgroup** — the detached supervisors along
with the daemon, and every `claude`, login shell and MCP server under them.
`setsid` gives a process its own session, not its own cgroup, so DRY-57's
durability was real and the deploy went round it. The unit now sets
`KillMode=process`: the signal goes to the daemon alone, the supervisors keep
holding their PTYs, and the daemon that comes back re-adopts them.

What that means in practice, and its limits:

- **Deploying mid-run is now an ordinary thing to do.** Agents keep working, and
  the pane reconnects on its own. An in-flight permission gate is still re-raised
  rather than preserved (the hook curl retries), and the rail's action line
  resets — so it is not literally free, just no longer destructive.
- **A few journal lines per deploy are expected**: `Unit process N remains
  running after unit stopped`. Those are the supervisors. They are the point.
- **`systemctl --user stop` is not `restart`.** Stopping leaves the supervisors
  running with nothing to adopt them until the unit starts again. That is the
  right behaviour — it is what makes a deploy safe — but a host being shut down
  for real wants the agents stopped first, not orphaned.
- Verified rather than reasoned about: `scripts/verify/prod-restart.mts` deploys
  over a live session on a throwaway unit and asserts the agent never noticed,
  with a control that puts the old behaviour back and asserts the opposite.

### Deploying from inside a Drydock session

Which is the obvious place to deploy from, since the sessions are right there.
The deploying shell is itself in the cgroup being restarted, so before this it
died partway through its own deploy — after the daemon restarted, before anything
that follows it ran, and with no error, because the shell was signalled rather
than failed.

`install-prod.sh` now detects this (it reads its own `/proc/self/cgroup`) and
re-execs itself under `systemd-run --user`, which gives it a cgroup of its own.
It still looks like an ordinary foreground command — same output, same exit
status — and prints one line saying it did so. Nothing to remember, and nothing
to arrange when deploying an OLD ref, which is the case that still needs it: the
unit installed comes from the ref being deployed, so `install-prod.sh v0.1.0`
puts a pre-DRY-87 unit in place and restarts under it.

### If prod won't start after a reboot: the node path

The unit pins an absolute path to `node`, and `install-prod.sh` used to render
whatever `command -v node` answered in the deploying shell. Under fnm that is
`/run/user/1000/fnm_multishells/<pid>_<ts>/bin/node` — a directory created for
that one shell and reaped with it. The unit on this host was pinned to a shell
that had exited days earlier and survived only because nothing had cleaned the
directory up yet; the next reboot would have left prod unable to start, with a
deploy log from days before saying it was healthy.

The path is now resolved through `/proc/self/exe` (node's own `process.execPath`)
to the version's real installation directory, and a path under `/run`, `/tmp` or
`/dev/shm` is refused rather than rendered. `Environment=PATH` gets the same
treatment, and it matters more: every spawned agent and shell inherits it, so a
deploy from an odd shell used to change what `claude`, `git` or `bun` resolve to
inside every session, silently. An fnm directory there is mapped onto the
resolved node's directory rather than dropped, since that is where the toolchain
lives; anything else ephemeral is dropped, and the drop is announced.

To see what this host would install, without installing it:

```sh
DRYDOCK_DEPLOY_PRINT_UNIT=1 deploy/install-prod.sh    # prints the unit, exits
```

Note the version is pinned deliberately, alias and all: node-pty is compiled
against this Node's ABI at install time, so a host that moves its default node
underneath prod should get a rebuild — rerun the script — rather than a segfault
on the first PTY spawn.

### If a deploy says the daemon isn't answering

Ask the probe on its own, without deploying anything:

```sh
DRYDOCK_DEPLOY_PROBE=1 deploy/install-prod.sh   # probes the configured port, exits
```

The deploy gives the restarted daemon 60 seconds to answer, which matters on a
host with many live agents: prod reconciles its sessions before it binds
(DRY-57), so time-to-bind grows with the number of supervisors.
`DRYDOCK_DEPLOY_PROBE_BUDGET` overrides it in seconds and exists for the
verification harness — a deploy should not need it.

It resolves the port from the prod `.env` the same way the deploy does — quoted
values and all, since that file is hand-edited — and prints what it saw.

- `HTTP 200` and `HTTP 401` are both a healthy daemon; the second is auth being
  on.
- `no HTTP response` means nothing is listening, and says so with the
  `journalctl` line to run.
- `answered HTTP 5xx` is either the daemon itself erroring — its catch-all
  turns any unhandled throw into a 500 — or a proxy with a dead upstream. Both
  leave something worth reading in the journal, so that line names it too.
- `answered HTTP <code>, but not as a Drydock daemon` means something ELSE is on
  that port, including when it answers 200, because the probe checks the body
  and not just the code. The journal is the wrong place for this one: if
  anything is already holding `:4318` the daemon loses the bind and exits, so
  find out what took the port.

## Who may use it (DRY-27)

The prod daemon binds `0.0.0.0:4318` and spawns commands as you. With no
credential configured that is exactly as open as it sounds — fine behind
Tailscale or a LAN you trust, and not fine on anything reachable more widely.
The daemon logs a warning at boot when it is bound to a non-loopback address
with no password, so a host in that state says so rather than being discovered.

With no password it also refuses browser pages and host names it doesn't know
(DRY-145; the rule and the two settings are in the README and `.env.example`).
The shell container on `:5321`, opened by `localhost`, IP or the machine's name,
needs nothing. Any other address for the shell or the daemon needs
`DRYDOCK_ALLOWED_ORIGINS` or `DRYDOCK_ALLOWED_HOSTS` in `~/.drydock/prod/.env`,
and the shell's banner and the daemon log say which. A monitor that calls
`/healthz` by a name the daemon doesn't trust gets only `ok` and `status`.

**A proxy in front of a daemon with no password must pass `Host` through
unchanged.** One that rewrites it to an IP or to `localhost` lets a page that
rebound its name to the proxy read `GET` answers, since those carry no `Origin`.
`proxy_set_header Host $http_host;` in nginx.

Turning it on is one line in `~/.drydock/prod/.env` and a restart:

```sh
# generate one rather than putting a plaintext password in a unit's environment
node --import tsx scripts/hash-password.mts        # → DRYDOCK_AUTH_PASSWORD_HASH=...
```

```ini
DRYDOCK_AUTH_PASSWORD_HASH=scrypt$16384$8$1$...
# DRYDOCK_AUTH_USER=owner                     # the login name; defaults to `owner`
```

Restarting prod costs live sessions a reattach, not their lives (DRY-57, and
DRY-87 for the deploy path specifically) — but an in-flight gate's rail line
resets, so prefer a moment when nothing is mid-run.

The signing key lands in `~/.drydock/auth-key-4318` on first use and is what
makes a restart (or a deploy, or a crash under `Restart=always`) not sign
everybody out. Back it up with the rest of `~/.drydock`, or set
`DRYDOCK_AUTH_SECRET` explicitly; deleting it is the blunt "sign everyone out
everywhere" lever.

**Accounts** need Postgres — `DRYDOCK_MULTI_USER=1` alongside
`DRYDOCK_DATABASE_URL`. Without the URL the daemon refuses to start rather than
running single-user in silence, so a half-applied config fails visibly on the
deploy rather than quietly on the security posture. The first account is seeded
from `DRYDOCK_AUTH_USER`/`_PASSWORD*` and adopts the desk and session history
already saved under `DRYDOCK_OWNER`; everyone else is added from the shell's
Accounts panel.

### Letting Switchyard watch (DRY-106)

A read token watches ticketed runs and does nothing else (README, "A token that
can only watch"). **Deploy first, then issue**: a daemon from before this with auth
off does not look at tokens, and treats whoever sends one as the owner.

```sh
cd ~/.drydock/prod                 # the port, and so the file, comes from this .env
node --import tsx scripts/access-token.mts issue switchyard | <store it in Signet>
node --import tsx scripts/access-token.mts list
node --import tsx scripts/access-token.mts revoke switchyard --audience read
```

`issue` prints the token to stdout only, and refuses to print it on a terminal
unless you add `--show`. It cannot be shown again: `~/.drydock/access-tokens-4318.json`
holds a hash. Check that path in the line each command prints to stderr. In Signet
the token belongs to Switchyard's project, since Switchyard reads it.

To replace one: revoke, issue, store, redeploy Switchyard. Its live terminal is
unavailable in between. Revoking needs no restart here and closes open connections
within five seconds; the daemon log says `read token revoked or expired`. Changing
the Drydock password does not touch it.

Private runs are not hidden from it. If a run must not be seen from Switchyard,
start it without a ticket.

### Letting Switchyard answer gates (DRY-109)

A separate token, so it can be revoked while watching goes on. It approves commands
on this host, so do not issue it before Switchyard can use it (SWY-630), nor before
this daemon is deployed: one with only DRY-106 refuses it, and one from before that
with auth off treats its holder as the owner.

```sh
node --import tsx scripts/access-token.mts issue switchyard --audience answer | <store it in Signet>
node --import tsx scripts/access-token.mts revoke switchyard --audience answer
```

In Signet it is a second secret in Switchyard's project. Each answer is one line in
the daemon log, `gate answered`, with the person Switchyard named, the ticket, the
tool and the decision. The reason and the command are not logged.

### Letting Switchyard start runs (DRY-139)

**Do not issue this token until the running release has DRY-140.** Without it
nothing tells Switchyard how a run ended, so every run ends there as `unknown`,
and no session is closed.

Before issuing it:

- DRY-127, DRY-129 and DRY-128 are in the running release.
- Drydock's tracker token has `runs:write`, and belongs to the Switchyard user
  named in Switchyard's `DRYDOCK_AGENT_USER`. A start checks that the run is
  claimed by that user, and only a run's own agent may end it.
- With accounts on, `DRYDOCK_TICKET_RUN_OWNER` names the account that owns these
  runs. Every start is refused until it does.
- `git fetch` from each repo's `origin` works from the daemon's bare environment,
  with no SSH agent and no prompt.
- `claude` has been run once in each repo and the folder trusted. In an untrusted
  one the CLI asks first, the prompt is typed into that question, the agent exits
  and the start is refused as `agent_exited`.

```sh
node --import tsx scripts/access-token.mts issue switchyard --audience start | <store it in Signet>
node --import tsx scripts/access-token.mts revoke switchyard --audience start
```

Revoking turns it off without a restart. Running sessions are unaffected. What a
stolen one can do is in the README. Settings: `DRYDOCK_TICKET_RUN_OWNER`,
`DRYDOCK_TICKET_RUNS_MAX`, `DRYDOCK_TICKET_RUN_CONFIRM_MS`,
`DRYDOCK_TICKET_RUN_LINGER_MS` (30 minutes a handed-back session stays open),
`DRYDOCK_TICKET_RUN_QUIET_MS` (2 hours). `.env.example` has the rest.

`the tracker refused a run's ending` in the log is final for that run. A 403 means
the tracker token does not belong to the run's agent.

Records are in `ticket-runs/` under the daemon's sessions directory, one file a
run. `could not stop the agent of a failed start` in the log names a process to
end by hand; the daemon keeps trying, and reports the run as `starting` until it
is gone. Do not roll back below DRY-138 once a start token exists: an older daemon
with auth off treats it as the owner.

## Shell (container)

Built and pushed by `.github/workflows/publish-shell.yml`, which publishes two
disjoint tag sets:

- every `main` push matching the paths filter — `shell/**`, `package.json`,
  `bun.lock`, or the workflow itself → `latest` + the full commit sha
- every release → `<major>.<minor>.<patch>` + `<major>.<minor>`, and nothing
  else

Both fire on a release, and the reason is the paths filter rather than the push:
a release-please merge commit touches `package.json`, `CHANGELOG.md` and the
manifest — **not** `shell/**` — so it is the `package.json` entry above that
makes the push run fire at all. Being a push to `main` is not sufficient. That is
also what makes the two runs build the *same* commit, which `dry-91` item 2
depends on. Splitting the sets keeps them from racing to write the same tag. The release build is *called* from `release-please.yml` rather
than triggered by the tag: release-please cuts the tag with `GITHUB_TOKEN`, and
GitHub creates no workflow runs from events that token authored, so a `push:
tags` trigger here would look correct and never fire (SERV-125).

To publish a tag cut *before* that fix, dispatch `publish-shell.yml` from `main`
and pass the tag as the `tag` **input**:

```sh
gh workflow run publish-shell.yml --repo Einlanzerous/drydock -f tag=v1.7.0
```

Back-publish only the **newest patch in its `X.Y` series**. The `X.Y` tag is a
float that construct-server pins to, so publishing `v1.7.0` while `v1.7.1` exists
would repoint `1.7` at the older commit and roll prod back one patch on its next
pull, with nothing in `versions.env` to record it — the same "walking a tag
backwards" hazard as below, one tag over.

Not enforced in the workflow, for two reasons and **not** because it would be
hard to scope — `from_release` already separates the release path from a hand
dispatch, so a guard could be written to skip the release call entirely. It is
not enforced because it is not reachable yet (every release in this repo's
history is a minor bump, so each `X.Y` has exactly one patch), and because the
enforcement most people reach for is the wrong one: refusing a superseded tag
also refuses the legitimate case of rebuilding `1.7.0`'s image after `v1.7.1`
exists. If it ever becomes reachable, the narrower fix is to publish `X.Y.Z` and
**skip** the `X.Y` tag, not to fail the run.

**Not** by dispatching *at* the tag ref. `workflow_dispatch` reads the workflow
definition from the ref you dispatch, so at an old tag it runs that tag's copy
of the file — the one with no semver logic — which publishes no semver tag at
all and rebuilds `:latest` from the old commit, walking the tag backwards. It
goes green either way, which is what makes it worth spelling out.

The image serves the static bundle and regenerates `/config.js` from env at
container start, so the same image works for any deployment:

- `DRYDOCK_DAEMON_PORT` (default `4318`) — daemon on the *same host the page
  was loaded from*, the normal setup. Works from localhost, LAN, or Tailscale
  without baked hostnames.
- `DRYDOCK_DAEMON_URL` — full URL for a daemon somewhere else entirely.

### Which commit is running

The published image carries `org.opencontainers.image.revision` (the commit it
was built from) and `org.opencontainers.image.source` (DRY-91):

```sh
docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' \
  ghcr.io/einlanzerous/drydock/shell:latest
```

These labels are the *only* way to ask this image what it is — the daemon runs
on the host, so there is no HTTP surface inside the container to probe — and
they are what construct-server's `delivery-facts.sh` reads to place drydock in
the delivery matrix.

`org.opencontainers.image.version` is set on a **release** build and absent on
every other one, and the absence is deliberate rather than an omission. A
release build takes the version from the tag release-please just cut, which is
the one moment the tag and the tree genuinely agree. Between releases there is
no semver to state: filling it from `package.json`, which carries the *last*
released version at every commit on `main`, would have every between-releases
build claim to be a release it isn't. An absent version is a legitimate row
that records the revision and shows the version as unknown; a confident wrong
one is the failure the label exists to avoid. A plain local `docker build` sets
no labels at all, so a hand-built image cannot be mistaken for a published one.

### construct-server stack

This is how construct-server actually runs it. Both details below were stale
here and are worth stating correctly, because they decide the blast radius of a
mistake on `:latest`: the image is **pinned**, via `DRYDOCK_TAG` in
construct-server's tracked `versions.env`, and Watchtower does **not** touch it.
Watchtower has been opt-in since SERV-75 — it monitors only containers carrying
`com.centurylinklabs.watchtower.enable=true`, which is four third-party leaves —
so nothing here auto-updates, and `deploy.yml` is the only path to the host.

(This page previously said "no Watchtower label — default means auto-update",
which was true before SERV-75 and inverts the conclusion.)

```yaml
  # --- DRYDOCK SHELL (web terminal multiplexer for AI CLIs) ---
  drydock-shell:
    image: ghcr.io/einlanzerous/drydock/shell:${DRYDOCK_TAG:-latest}
    container_name: drydock-shell
    restart: unless-stopped
    ports:
      - "5321:80"
    environment:
      - DRYDOCK_DAEMON_PORT=4318
    networks:
      - construct_net
```

Then `docker compose up -d drydock-shell` and open `http://<host>:5321`.

The daemon is *not* in compose on purpose: it must run on the host (see table
above). The shell container only serves static files — the browser talks to
the daemon directly on `:4318`, so nothing needs to cross the docker network
boundary.

## Local smoke test of the image

```sh
docker build -f shell/Dockerfile -t drydock-shell:local .
docker run --rm -p 5321:80 -e DRYDOCK_DAEMON_PORT=4318 drydock-shell:local
# http://localhost:5321 — check /config.js reflects the env
```
