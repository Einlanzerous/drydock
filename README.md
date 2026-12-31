# <img src="docs/logo.svg" alt="" height="26" align="top"> Drydock

<img src="docs/screenshot.png" alt="Drydock — durable agent PTYs in a multi-pane web shell" width="900">

A per-host **daemon that owns AI-CLI PTYs** (`claude`, `gemini-cli`, plain shells)
plus a **Vue 3 + xterm.js web shell** that attaches to them. The daemon — not any
client — holds the PTY master for the whole life of the child process, so sessions
survive disconnects, sleep, and multi-day gaps. The browser is just a viewer.

> PoC for [IDEA-3]. Scope here is the **thin magic slice**: durable PTY sessions,
> a multi-pane xterm grid, and the `PreToolUse` hook-based in-place approval loop —
> enough to decide whether this beats just using warp/tmux.

## Architecture

```
┌───────────────────────────┐        WebSocket (attach/detach, replay)
│  shell/  (Vue 3 + xterm)  │◀───────────────────────────────────────┐
│  multi-pane grid, viewer  │        HTTP (session list / spawn)     │
└───────────────────────────┘                                        │
                                                                     ▼
                                       ┌────────────────────────────────────────┐
                                       │  daemon/  (Node + node-pty + ws)       │
   claude PreToolUse hook ─ HTTP ─────▶│  • owns PTY master per session         │
   (curl → /hook/pretooluse)           │  • ring-buffer scrollback + replay     │
   claude SessionStart hook ─ HTTP ───▶│  • holds approval gates open for a UI  │
   (curl → /hook/sessionstart)         │  • briefs agents from ticket + thread  │
   claude Stop hook ─ HTTP ───────────▶│  • resolves ticket repo → spawn cwd    │
   (curl → /hook/stop)                 │  • per-ticket git worktree isolation   │
                                       │  • marks idle ("Your turn") on Stop    │
                                       │  • one per host; password-optional     │
                                       └────────────────────────────────────────┘
                                                        │ spawns  claude --settings <hooks>
                                                        ▼  (PTY in the ticket's worktree/cwd,
                                                           DRYDOCK_SESSION_ID in env)
                                              claude / gemini-cli / shell
```

The wrapped CLI owns its own auth — Drydock never touches API keys. The
subscription-billed CLI *is* the access model; that's why we wrap it.

## Why a daemon (not ssh + tmux)

Durability is table stakes — a tmux *server* already owns the PTY independent of
client attach/detach. The point of building our own is the layer on top: an
always-visible multi-agent grid and **hook-based in-place approval** — a pane
lights up when its agent hits a permission gate and you approve in the UI, the
decision pre-empting the CLI's own prompt. That's the part nothing else gives you.

## Backend language decision (IDEA-4)

**TypeScript** for the daemon, **Bun** as package manager / task runner, with the
daemon process on **Node** (node-pty's V8 dependency — see caveat above). Trade-off:

| | Go | TypeScript (chosen) |
|---|---|---|
| PTY/process control | strong; ConPTY direct | `node-pty` wraps ConPTY + Unix |
| Distribution | single static binary | Node runtime (or `bun build --compile` for the non-PTY parts) |
| Shared types w/ Vue shell | no | **yes** (one protocol type) |
| Time-to-PoC | slower | **fastest vertical slice** |

For the PoC, time-to-slice and shared types win. Bun gives fast installs and runs
the shell; the daemon runs on Node because node-pty needs V8's C++ API. If Drydock
graduates, revisit Go — its single-binary-per-host story is genuinely cleaner here
than a Node + native-addon deploy, so the daemon is the most likely thing to port.

## Run it

Two terminals for dev. For a stable prod instance (systemd daemon on `:4318` +
nginx shell container on `:5321`, immune to dev's `--watch` restarts) see
[docs/deploy.md](docs/deploy.md). [Bun](https://bun.sh) is the
package manager + task runner; `bun install` also compiles the `node-pty` addon
(via `scripts/build-native.mjs`). Agents and contributors: [CLAUDE.md](CLAUDE.md)
has the build caveats, the second-instance verification pattern, and the tracker
smoke-test checklist — read it before touching `daemon/src/`.

```bash
bun install            # installs both workspaces + builds node-pty

bun run up             # daemon + shell in one command (+ Postgres, if declared)
bun run up:local       # same, daemon locked to 127.0.0.1
```

Or start the halves separately, which is what you want when only one of them is
being changed (the daemon's `--watch` restart destroys live PTYs):

```bash
bun run daemon         # → :4317  (runs on Node, see below; binds 0.0.0.0 — LAN/Tailscale)
bun run daemon:local   # same, locked to 127.0.0.1
bun run shell          # → http://0.0.0.0:5320  (runs on Bun; binds LAN by default)
```

The daemon API is **unauthenticated by default**, and that is a real decision
rather than an oversight: a fresh clone has to work with nothing configured, and
the daemon's whole job — `POST /api/sessions` with a `command` — is remote code
execution by design. So out of the box, keep it on `127.0.0.1` or a trusted
LAN/Tailscale.

With no password the daemon still refuses **browser pages it doesn't know**
(DRY-145), so that some other site open in your browser can't call it, by its
address or by pointing its own name at it. A page is refused unless the name it
called the daemon by is an IP, `localhost` or a name of this machine, and the
page itself is the daemon's own address, the shell on port 5321 or 5320, or one
you listed. The shell shows the refusal and the setting that would allow it:

- `DRYDOCK_ALLOWED_ORIGINS=http://box.lan:8080`: a shell on another machine or
  port.
- `DRYDOCK_ALLOWED_HOSTS=box.lan`: a DNS name for the daemon that isn't this
  machine's own. A daemon bound to loopback trusts none of the machine's names,
  so there it is needed for any name but `localhost`.

Only add one you recognise. curl and other programs are not affected: a password
is what keeps those out, and it turns this check off.

A spawn may carry per-run environment variables (`env`, DRY-66) — for values
two concurrent agents need to differ on, which is exactly what the daemon's own
environment cannot express. Keys are `[A-Z][A-Z0-9_]*` and refused with the key
named, not filtered, since a scoping value that vanishes in transit is worse
than a spawn that fails. `PATH`, `LD_*`, `NODE_OPTIONS`, `HOME`, the proxy
family and `DRYDOCK_*` are refused: not as a boundary — the same request already
chooses the `command` — but because they change what the daemon's own spawn
resolves to, and what its permission-gate hooks call back through. So are the
two keys the daemon would otherwise silently overrule: `TERM`, which it sets
itself, and `CLAUDE_CONFIG_DIR`, which it reads its own copy of to find a
finished run's transcript.

From the daemon's own environment a session gets a named list: `PATH`, `HOME`,
locale, proxies, the login session, the Claude and cloud sign-ins, and the common
toolchains (DRY-147). The daemon's settings and anything else in its `.env` stay
out, and the session's log names what did. `DRYDOCK_SESSION_ENV=KUBE_*,MY_VAR`
passes more on. This stops accidents and is not a boundary: a session runs as the
daemon's user and can read its files.

Give it a password (`DRYDOCK_AUTH_PASSWORD`, or a hash from
`scripts/hash-password.mts`) and it requires a sign-in: the shell shows a login
view instead of the desk, and everything it does afterwards carries a token —
the API, the gate stream, and each terminal's WebSocket. Spawned CLIs are
unaffected; each session's hooks get their own key, good for `/hook/*` and
nothing else (and `/hook/*` is only answered for this machine, sign-in or not).
That is what makes a public hostname (DRY-70) possible at all —
TLS encrypts the channel, it does not decide who may open one.

Add `DRYDOCK_MULTI_USER=1` **and** a `DRYDOCK_DATABASE_URL` for accounts: a desk,
a session history and a set of sessions each. Without a database there is
nowhere to keep accounts, so that combination refuses to start rather than
quietly running single-user. A run can be started *shared*, which everyone
signed in can see and watch — read-only, since watching somebody's agent is not
supervising it.

#### A token that can only watch

Another service, such as Switchyard, can be given a token that watches runs and
does nothing else (DRY-106): it lists sessions that have a ticket, follows their
gates and exits, and reads their terminals. It cannot type, answer a gate, start
or stop anything, or read a file, and every other route refuses it.

```sh
node --import tsx scripts/access-token.mts issue switchyard     # printed once; pipe it
node --import tsx scripts/access-token.mts list
node --import tsx scripts/access-token.mts revoke switchyard --audience read
```

A token lasts until it is revoked, or through `--expires YYYY-MM-DD`. Revoking
needs no restart and closes its open connections within five seconds. Changing
the Drydock password does not affect it.

**Private does not hide a ticketed run from it.** Private and shared are about the
accounts on this Drydock; a read token sees every session with a ticket, gates in
full, and its holder decides who may look. A run with no ticket is never shown,
nor is a workspace's zsh. The ticket panel names who can watch. With auth off the
token still limits its holder but protects nothing, since anyone who can reach the
port can send no token at all.

#### A token that can only answer

A second kind of token approves or denies one waiting gate and does nothing else
(DRY-109). It cannot list, watch, type or start anything, and no token does both:
a service that watches and answers holds one of each, under one name.

```sh
node --import tsx scripts/access-token.mts issue switchyard --audience answer
node --import tsx scripts/access-token.mts revoke switchyard --audience answer
```

It answers only for an **unattended** run that has a ticket, and stops working on
one the moment somebody takes it over. With several accounts, only a run started
as shared can be answered this way; private is the default. There is no "always
allow". Every answer must name a person, whom the agent and the daemon log are told
about as named by that service: Drydock cannot check the name.

**Whoever steals one can approve any command such a run is waiting on, under any
name.** Issue it only when something is ready to use it.

#### A token that can only start a run

A third kind starts one unattended run on one ticket, and asks how that went
(DRY-139). Every other route and socket refuses it.

```sh
node --import tsx scripts/access-token.mts issue switchyard --audience start
node --import tsx scripts/access-token.mts revoke switchyard --audience start
```

| route | what it does |
|---|---|
| `POST /api/ticket-runs` `{ticket, run_id, not_after}` | starts a run, once per `run_id` |
| `GET /api/ticket-runs/{run_id}` | `starting`, `started` or `refused`; 404 if never accepted |
| `GET /api/ticket-runs/preview?ticket=` | what a start would do, writing and fetching nothing |

The caller chooses a ticket key and a run id and nothing else. The repo, branch,
prompt, command, owner and permission mode all come from this host, and any other
field is a 400. Example requests and answers are in
`scripts/verify/ticket-runs-examples/`.

A start is refused, with a code naming why, unless Switchyard says the run is
claimed for that ticket, the ticket is open and has a review mode, the repo is a
checkout with an `origin`, nobody is already working on the ticket, and the host
is under its limit (`DRYDOCK_TICKET_RUNS_MAX`, default 3). A run always uses the
`auto` permission mode, whatever this host's own setting; if the agent reports
any other, it is stopped. So **its commands run without anybody approving them**,
except where the CLI or one of this host's `ask` rules stops to ask (DRY-126).

**Whoever steals one can start an agent that runs commands unapproved**, on
any open ticket with a review mode that Switchyard has claimed for that run, as
many at a time as the limit allows. Anyone who can edit such a ticket is steering
that agent. A container per run (DRY-118) would be the stronger answer and is not
built. With auth off the token still limits its holder but protects nothing.

Once a run has started, the daemon tells Switchyard which session it is and then,
once, how it ended: `finished`, `failed` with a reason, or `stopped` (DRY-140). A
turn counts after 10 seconds with no hook and no terminal output, or after 15
minutes without a hook if the terminal never goes quiet. A run that has handed
back is closed 30 minutes later, unless somebody has replied or taken it over.
One that left a background task or a wake-up behind is paused, not handed back:
if nothing comes of it, it can stay open about two and a half hours, and longer
if something keeps waking it.

**Do not issue a token until the running release has DRY-140.** Without it every
run ends in Switchyard as `unknown`.

### Is it healthy, and is it suspect?

`GET /healthz` is a report and `GET /readyz` is a signal (DRY-48). Both are
unauthenticated, and neither is an instruction to restart.

`/healthz` carries a `status` of `ok`, `degraded` or `down`, and the parts it is
derived from: the fault count (uncaught exceptions and unhandled rejections this
process has taken, with the last one quoted), the session registry and the
on-disk index a restart reads it back from, the log sink, the tracker, and the
workspace store. `degraded` means something is broken that costs nobody a live
PTY — a dead store, a tracker that can't be reached, a log file that can't be
written, or a fault the process stayed up through. **`ok` is still false only
for `down`**, which means the daemon cannot enumerate its own sessions; a daemon
holding five agents after one uncaught exception is suspect, not down, and
bouncing it for that is the thing the whole design is arranged to avoid.

`/readyz` is what something polls on a timer: synchronous, 200 or 503, and
deliberately blind to the store and the tracker — an outage in either costs
nobody a session, while `/healthz` may block for the store's connect timeout.
It reports `suspect` so a supervisor can see a fault without acting on one.

Once "suspect" is expressible, the crash policy stops being a boolean:
`DRYDOCK_EXIT_ON_UNCAUGHT=idle` stays up while the daemon still holds sessions
and exits once it holds none, so the reattach a restart costs is paid at the
moment it costs nothing. "Holds" includes a run that has *finished* and not been
dismissed — that card and its scrollback don't survive a restart, and DRY-60
exists to keep it on screen until somebody has seen it.

### Bun + node-pty caveat (why the daemon runs on Node)

The daemon process runs on **Node**, not Bun: `node-pty`'s native addon uses the
**V8 C++ API** (`v8::Value::ToString`), which Bun's JavaScriptCore runtime doesn't
provide — it loads but segfaults on the first PTY spawn. Two consequences baked
into the scripts:

- The `bun run daemon` script invokes `node` explicitly (`node --import tsx ...`).
  Bun honors an explicit `node` and routes to the real Node binary, so the command
  still works — it just doesn't run the daemon *on* Bun.
- `node-pty` must be compiled by **Node's** node-gyp. Bun's own install-time build
  (and `bun x node-gyp`) compiles against Bun and produces a binary that crashes.
  The `postinstall` runs `node scripts/build-native.mjs` to build it correctly.

Everything else — dependency install, the Vue shell, task orchestration — is pure
Bun. If `node-pty` ever ships a clean N-API build (no V8 C++ API), the daemon can
move onto Bun too.

Open <http://127.0.0.1:5320>, set a working dir, and spawn a `claude` or `bash`
session. To exercise the approval loop, ask the agent to run a shell command
(e.g. *"run `ls -la` for me"*): the `Bash` tool trips the `PreToolUse` hook, the
daemon holds the call open, the pane's border turns red, and you Approve / Deny
in the UI — the decision pre-empting Claude's own prompt. The hooks are injected
into every spawned session (`claude --settings`), so any working dir works with
no per-repo setup.

## The workspace

- **Windowed multi-pane desktop.** Every session is a window: drag/resize freely
  in Float mode, or let Tile/Focus manage the rects
  (`composables/useWindowManager.ts`). Minimizing sends a still-running session
  to the rail's **DOCKED** lane — the daemon owns the PTY, so a hidden pane
  costs nothing; a pending approval keeps its dot pulsing so a gated session
  can't get lost.
- **The rail (DRY-49).** One component owns the bottom edge, in two lanes
  separated by depth rather than colour: **UNDERWAY** (raised, agent-owned —
  unattended runs that change on their own) and **DOCKED** (recessed,
  you-owned — windows you minimized, which never change unless you touch them).
  It reserves a constant 98px that Float/Tile/Focus subtract before laying
  windows out, so a gate firing mid-drag never reflows the desk.
- **A link to one session (DRY-108).** The address of a session is

  ```
  <shell URL>#session=<session id>
  ```

  for example `http://your-host:5321/#session=3f6c…`, where the id is `id` from
  `GET /api/sessions`, percent-encoded. It works on a fresh tab and on one
  already open, and waits through the sign-in step. The session opens in a view
  over the desk (**Back to desk** closes it); the saved layout is not touched. An
  unattended run that is waiting on a gate, with no window of its own on screen,
  opens with the rail's gate panel on that run instead. A session that has exited
  but is still listed is shown, scrollback and all. One that is gone, or that you
  may not see, gets the same message either way. The fragment is removed from the
  address bar once it has been answered. It carries the id and nothing secret,
  and never reaches a server. The run-end tracker comment uses this form when
  `DRYDOCK_SHELL_URL` is set.
- **Composite ticket workspace (DRY-21).** *The* way a ticket spawns (DRY-36
  collapsed the old separate agent-window path): one window binding the ticket
  and two independent PTYs — the agent on top, a co-located `zsh` below — with
  a pull-down ticket drawer that overlays the panes instead of resizing them.
  It opens in its most-agent state: drawer closed and shell collapsed, each one
  click away. Split ratio and collapse state persist.
- **Live tracker sidebar (DRY-11/17).** Open tickets from the active tracker,
  grouped by repo, with collapsible groups and one box that does both filtering
  and search. Bare text filters what is loaded; `project=`, `status=`,
  `assignee=` and `epic=` become filter pills, completed from the tickets on
  screen (DRY-82). A term the pull can't contain — a closed ticket, or one
  outside the fetched projects — is looked up through the tracker and shown
  under **elsewhere in …**, separately from the groups, because it is not part
  of this pull. Picking any of them opens the ticket detail as a floating,
  raiseable window (DRY-20) — read the (markdown-rendered) description, adjust
  cwd/worktree/prompt, then **Spawn Agent**.
  - The project chips and the `backlog` switch below the pills are a different
    thing and stay looking like one: they change what the daemon **fetches**,
    which is a tracker round trip, where a pill is instant and local.
- **Epics roll up their children (DRY-13).** Inside a repo group, tickets nest
  under their epic behind a second chevron, and the epic row carries a badge and
  a real progress rollup — `13/18 done`, with a bar split by status — so a
  collapsed epic still says something. Those counts come from the tracker and
  cover *every* child, not the ones this pull happened to fetch: one extra
  request on Jira (`parent in (…)` answers all epics at once), one per epic on
  Switchyard. A provider that can't answer degrades to counting loaded children
  and drops the completion ratio rather than reporting a false one. `epic=`
  is one of the filter pills, and searching an epic's key finds its children.
  **Epics ignore the backlog toggle** — that
  exclusion exists because a real backlog is enormous and the epics inside it
  are not, and an epic left out is exactly the header its in-flight children
  needed. A child can still name an epic outside the configured project scope;
  that row heads its group anyway, marked *not pulled*, and expands rather than
  opening a ticket.
- **`Ctrl K` quick-launch.** Fuzzy-search tickets by key/title/repo; `↵` opens
  the selection's ticket panel. Three pinned rows above the list — **shell**,
  **claude**, **workspace** — start a session with no ticket behind it, and the
  palette is the one entry point for all three (DRY-82: the header's `+ claude`
  and `+ workspace` buttons folded in here). They are matched by the query like
  the tickets are, so "type `wo`, `↵`" reaches the workspace row; there is no
  chord for any of them, which is why the old `⇧↵` shell shortcut is gone rather
  than pointing at one of three. It works with focus inside a terminal, which is the
  normal state once a spawned pane grabs the keyboard: the shell claims the
  chord in the capture phase (DRY-43). **The trade: `Ctrl K` no longer reaches
  any shell**, so readline's kill-to-end-of-line is gone in every pane — use
  `Ctrl U` (kill to start) or `Ctrl W` (kill previous word), or rebind the
  palette in `App.vue`'s `isPaletteChord` if you'd rather keep `^K`. Dismissing
  the palette hands the keyboard back to the terminal it was opened from.
- **Copy and paste in a pane (DRY-71).** `Ctrl+Shift+C` copies the selection,
  `Ctrl+Shift+V` pastes — the same pair a Linux terminal uses, and they work
  between two Drydock windows. `Ctrl+Insert` / `Shift+Insert` and the
  right-click menu also copy and paste, and did before this ticket; they were
  simply undocumented. Only `Ctrl+Shift+C` was ever missing, because no browser
  raises a `copy` event for it. **`Ctrl+C` is still SIGINT and `Ctrl+V` is still
  literal-next**, deliberately: on a desk full of agents, a stale selection
  turning an interrupt into a copy is a bad trade for a selection that's easy to
  leave behind. The chord is claimed only *inside* a pane: press `Ctrl+Shift+C`
  anywhere else on the desk and it's still your browser's inspect-element
  shortcut. macOS is unaffected — `Cmd+C` / `Cmd+V` were never intercepted.
  None of this needs HTTPS: it goes through clipboard *events*, not
  `navigator.clipboard`, which doesn't exist on the plain-HTTP origin prod is
  served from.
- **Markdown doc viewer (DRY-35).** Ctrl/Cmd-click a `*.md` path in any
  terminal pane and it opens rendered (sanitized `marked` + DOMPurify) in a
  floating window; relative links inside a doc navigate in place, and a refresh
  button re-reads files agents rewrite mid-session. The daemon serves the file
  confined to that session's working tree (`/api/sessions/:id/file`) — with one
  exception, its own handoff document, matched by exact equality against the
  path the API advertised (DRY-63). Ticket descriptions render through the same
  pipeline.
- **In-place approval loop.** A `PreToolUse` gate lights the pane (border turns
  red) and Approve/Deny in the UI pre-empts the CLI's own prompt. Ticket spawns
  default to the **Auto** toggle (DRY-22), starting the agent in hands-off
  permission mode, where the daemon raises no gate of its own (DRY-5). Under
  `bypassPermissions` it answers allow; under `auto` and `dontAsk` it answers
  nothing, so that Claude Code's classifier or refusal decides (DRY-129).
- **Autonomous runs (DRY-49).** "Run autonomously" on the ticket panel starts a
  run with no window at all: it gets a card on the rail, the daemon types and
  submits the prompt itself, and it always works in a worktree. It is
  **How much it may do without asking is host policy**
  (`DRYDOCK_AUTONOMOUS_PERMISSION_MODE`), overridable per run from the launch
  panel: `manual` gates every tool through the rail, `acceptEdits` leaves file
  edits to Claude Code, which accepts those inside the working directory and asks
  about the rest and about protected paths (a gate, DRY-141), and still stops for
  Bash and WebFetch, `bypassPermissions` runs
  everything, `auto` leaves each call to Claude Code's classifier and can now and
  then ask, and `dontAsk` never asks but refuses whatever no allow rule covers
  (the built-in PR-watching prompts need allow rules for `git` and `gh` there).
  A call matching one of your own `ask` rules is gated in every mode but
  `dontAsk`. It ships as `manual` — the posture the rail was built for — so loosening
  it stays a decision somebody made rather than one they inherited. An unanswered gate
  waits an hour (not the supervised 300s) and is then explicitly **denied with a
  reason** and the run ended, because the alternative — the CLI falling back to
  its own prompt inside a PTY nobody can see — is a run that looks busy forever.
  Because a run in `manual` or `acceptEdits` stops at its first command,
  **starting one takes a confirmation** (DRY-96): `POST /api/sessions` answers
  422 `mode_asks` unless it carries `acceptGates: true`, and the launch panel
  asks for a second press.
  Every run that ends writes a **handoff document** (`~/.drydock/runs`) and, when
  the tracker supports comments, posts a line on the ticket pointing at it.
  Clicking a card offers **Watch** (a window, still autonomous) or **Take over**
  (an ordinary session; one-way).
- **A run's output over HTTP (DRY-63).** `GET /api/sessions/:id/transcript`
  returns what a session printed, ANSI stripped and capped at 1 MiB (the tail —
  a run's last words are the ones worth keeping). It exists because stdout is
  the one stream nothing but Drydock captures: Claude Code's print mode writes
  its end-of-run `{"type":"result",…}` event — `total_cost_usd`, `num_turns`,
  `usage` — to stdout and to no file it keeps, so the PTY holds the only copy.
  The response carries **`complete`**, and that is the field to branch on: the
  scrollback ring is finite, so a long run's early output is genuinely gone, and
  `complete: true` is a guarantee that it isn't. Readable until the sweep clears
  the session, so read it on `session-exit`.
- **"Your turn" indicator (DRY-18).** The injected `Stop` hook flags a session
  idle when the agent yields; the window badge and dock light up. A turn ending
  means "done *or* waiting on your reply" — the UI never claims "complete".
- **Layout persistence (DRY-14, DRY-28).** Window positions, sizes, dock state,
  z-order, and layout mode survive reloads — and, since the *daemon* holds them
  rather than the browser, they follow you to whatever client attaches next.
  Arrange the desk on the desktop, open the shell on a laptop, get the same desk
  (`composables/layoutStore.ts` → `/api/workspace` → `daemon/src/state/`).

## Two tiers: with a database, and without

One env var, `DRYDOCK_DATABASE_URL`, decides which one you're running. Both are
real; they're aimed at different things.

**No database — try it.** `bun install && bun run up` and nothing else. State
goes to a JSON file (`~/.drydock/state-<port>.json`). This is the default and a
complete Drydock: sessions survive disconnects, scrollback replays, autonomous
runs work. It's how you find out what this is.

**With a database — the recommended path for a stable platform.** Point
`DRYDOCK_DATABASE_URL` at a Postgres and the daemon migrates its own schema on
first use. Worth it if you're doing multi-machine agentic work, or solo work you
expect to keep across weeks. What it buys today is one queryable place for state
that isn't a file on one host's disk — which is what makes a desk arranged on
the desktop the same desk on the laptop, and what durable per-session history
(DRY-56) is being built on.

Two things that are easy to assume and wrong:

- **The tier is not the deployment shape.** The single-host profile (DRY-25) is
  one pull-and-run command with isolation, and a database container coming up
  beside it is entirely normal. The no-database tier is about zero setup, not
  about being containerless.
- **Process durability isn't what the database buys.** How long a session lives
  is a property of how this host runs its PTYs (DRY-57's detached supervisors),
  and it is identical in both tiers — whatever survives, survives without a
  database, and adding one buys none of it.

What the file tier can't do: it's local to one host and it holds exactly one
desk per workspace name — there's nothing to query, nothing retained about
sessions that have ended, and no second daemon can share it.

There is no third mode. "Central Postgres" and "Postgres in Docker" are the same
code path reached by a different URL, because a mode exercised in only one
deployment is a mode that breaks in the other. `DRYDOCK_DB_LOCAL=1` in `.env`
makes `bun run up` start that container (`deploy/compose.db.yml`, loopback-bound
on `5433`) and point the daemon at it.

### When the store is unreachable (DRY-28, DRY-58)

An unreachable store **degrades, never escalates**: the daemon still boots,
still spawns agents, still replays scrollback; `/api/workspace` answers 503 and
the shell keeps its localStorage mirror. Window positions must never be able to
cost you a running agent.

It also recovers on its own. The shell retries in the background (5s out to 30s)
and flushes whatever you arranged during the outage the moment the store is back
— no page reload, and no daemon restart, which is the point: a restart is the
most disruptive thing you can do to a host full of running agents, and needing
one to recover a window position would be absurd. While it lasts, the desk says
so once, quietly, and the line clears itself when it stops being true.

If two clients disagree — the outage started before this browser ever read the
daemon's copy, and both have a desk — whoever actually *arranged* one wins. A
window appearing because a new session was found doesn't count as arranging, so
a browser that has never seen your desk can't overwrite it with a from-scratch
one.

`/healthz` reports the store alongside the daemon, and distinguishes a store
that's down from one inside its retry window (`store.cooling` + `retryInMs`) —
`ok` there is still an answer about the daemon, which is up either way. That
endpoint has an opinion about the daemon itself now, too — see
[Is it healthy, and is it suspect?](#is-it-healthy-and-is-it-suspect) above.

State is keyed by an `owner`: the constant `local` (`DRYDOCK_OWNER`) with auth
off or a single account, and the signed-in account's id under
`DRYDOCK_MULTI_USER` — where the first account adopts what `local` already had,
so turning accounts on doesn't lose the desk you were using (DRY-27). `DRYDOCK_WORKSPACE` defaults to `<hostname>-<port>`, so "the desk follows
you" means one daemon and any number of clients; two daemons share a desk only
if you deliberately give them the same workspace name.

## Layout

- `daemon/` — PTY-owning backend. `session.ts` is the core (PTY ownership,
  scrollback, approval gates); `manager.ts` is the session registry;
  `server.ts` is the HTTP + WS surface; `repos.ts` resolves a ticket's repo
  name to its real working directory on this host; `worktree.ts` creates and
  prunes the per-ticket agent worktrees; `tracker/` holds the provider
  abstraction (fixture / Switchyard / Jira behind one interface); `state/`
  holds workspace persistence (JSON file or Postgres behind one interface,
  with the SQL migrations).
- `shell/` — Vue 3 viewer. `components/TerminalPane.vue` is the core pane
  (xterm + approval overlay); `WindowFrame.vue` + `composables/useWindowManager.ts`
  do the windowing; `WorkspacePane.vue` is the composite ticket workspace;
  `TicketDetail.vue` is the read-then-spawn panel; `RunRail.vue` owns the
  bottom edge (unattended runs and minimized windows in one component, DRY-49)
  with `GatePanel.vue` as the out-of-pane decision surface; `TrackerSidebar.vue`
  and `QuickLaunch.vue` (Ctrl K) round out the chrome.
- `daemon/src/runs.ts` — what an autonomous run leaves behind: a handoff
  document on disk, and a tracker comment pointing at it.
- `daemon/src/hooks.ts` — the `PreToolUse` + `Stop` + `SessionStart` hooks the
  daemon injects into every spawned `claude` via `--settings` (no per-repo
  install). `daemon/src/protocol.ts` is the wire protocol, duplicated verbatim
  in `shell/src/lib/protocol.ts` — keep them in sync.
- `hooks/` — the same hook config as a standalone snippet (reference / manual
  fallback only; the daemon injects it automatically).
- `deploy/` + [docs/deploy.md](docs/deploy.md) — prod: systemd user unit for
  the daemon, GHCR nginx image for the shell (DRY-19).
- `CLAUDE.md` — agent/contributor onboarding: build, the load-bearing
  invariants, the recurring traps, conventions.
- [docs/decisions/](docs/decisions/) — one doc per ticket: the trap list that
  ticket produced, including the tracker smoke-test checklist. Find them with
  `ls docs/decisions`; read the one for a surface before changing it.

## Ticket-driven sessions

Picking a ticket (sidebar or `Ctrl K`) opens its description, **its comment
thread and the epic it hangs off** (DRY-76); the panel shows the resolved
**working directory** (editable — projects with no repo default to `$HOME`,
which you can override). **Send to agent** spawns `claude` there and the ticket
rides into the agent's context via a `SessionStart` hook (`curl →
/hook/sessionstart`) — not typed into the prompt.

The thread is on the panel for the same reason it is in the brief: a correction
recorded in the comments is invisible in a description that still says the old
thing, and until DRY-76 the agent read that correction and the human choosing to
spawn it did not. Comments are newest-first, and the panel says how much of the
record it is showing ("showing the 20 most recent of 63") rather than implying
it has the lot.

The brief is the description **plus the comment thread and the nearest epic's
key** (DRY-53). Comments matter because that's where decisions, design reviews
and handoffs get recorded — brief an agent from the description alone and on any
ticket with history you have briefed it from the one document the team stopped
updating. It fits a budget rather than being concatenated: Claude Code truncates
hook context past 10000 characters, so the thread keeps a reserved slice a long
description can't crowd out, the newest comments are the ones kept, and anything
withheld is said out loud ("showing the 3 most recent of 11 comments") rather
than silently dropped. The prompt is pre-filled with your instruction and left
for you to send (no auto-submit) — the daemon types it once the CLI has actually
started listening, which is a second or two after the pane appears (DRY-88).

What it is pre-filled WITH is host config (`DRYDOCK_AGENT_PROMPT`, DRY-94), with
`{key}`/`{repo}` for the ticket — so the instruction every agent on a host starts
from is an env var rather than something baked into the shell image. The shipped
default tells the agent to see the change through review: open a PR, attach it to
the ticket, and address the CI reviewer's comments, in a loop bounded at three
rounds so an unattended run can't sit forever on a PR that never gets reviewed.
The hooks are injected by the daemon (`claude --settings`), so they work
regardless of cwd — no per-repo `.claude/settings.json` needed.

Repo→directory mapping is host config on the daemon: `DRYDOCK_REPOS_ROOT`
(default `~/projects`, so repo `argosy` → `~/projects/argosy`) with per-repo
overrides via `DRYDOCK_REPO_PATHS="construct-server=~/construct-server,imperium-loop=~/imperium-loop"`.
A name that resolves to no existing directory falls back to `$HOME`.

**Worktree isolation (DRY-15).** When that repo is a git work tree, the agent
doesn't run in your checkout — it gets its own **git worktree** on branch
`agent/<TICKET>` under `~/.drydock/worktrees/<repo>-<TICKET>` (configurable via
`DRYDOCK_WORKTREES_ROOT`; set `DRYDOCK_WORKTREES=0` to disable). So two agents on
the same repo never clobber each other's working tree. The panel previews the
worktree/branch and lets you edit or opt out before spawning. Worktrees are
**kept when you close the session** — the agent's branch may hold work you want to
merge or inspect, and re-spawning the same ticket reuses the worktree — so removal
is on demand (the panel's **Reset**, or `POST /api/worktrees/remove`). Repo-less
projects (e.g. an ideas board) have no worktree and run directly in the cwd.

**Reaping them (DRY-90).** Kept-on-close used to mean kept forever, so a host
grew a full checkout per ticket. A worktree is now removed once it holds nothing
unrecoverable — clean, and every commit either pushed or already in the default
branch — *and* the work is finished, meaning the branch is merged or the ticket
is closed. Both halves, always: no trigger may skip the safety check, closing a
window never deletes anything on its own, and a session in the worktree outranks
everything — including one belonging to another daemon on the same host, since
the worktrees root is shared while each daemon's session registry is not. The branch is always kept. It runs at boot (which is when a merge
that landed while the daemon was down gets noticed) and every
`DRYDOCK_WORKTREE_REAP_MS` after that; set it to `0` to never reap. Anything
removed is named in the daemon log, with the branch it kept.

## Tracker config

The sidebar/palette default to a built-in fixture set. Point at a live tracker
with host config (copy `.env.example` → `.env`, which the daemon auto-loads;
real env vars win over the file). For Switchyard:

```bash
DRYDOCK_TRACKER=switchyard
DRYDOCK_SWITCHYARD_URL=http://localhost:4002   # REST API base; provider adds /v1
DRYDOCK_SWITCHYARD_TOKEN=sw_…                   # sent as a Bearer token, host-side only
```

On Switchyard, every agent session on a ticket also reports whether it is working,
waiting or done, so the ticket shows who is on it (DRY-107). That needs a token of an
**agent** user holding `presence:write`; without one the reports are refused, logged
once per session, and nothing else changes.

Or Jira (DRY-10) — one provider covers both Cloud and Server/Data Center:

```bash
DRYDOCK_TRACKER=jira
DRYDOCK_JIRA_URL=https://yourco.atlassian.net  # or https://jira.corp.example (Server/DC)
DRYDOCK_JIRA_EMAIL=you@yourco.com              # Cloud only — pairs with the token as Basic auth
DRYDOCK_JIRA_TOKEN=…                            # Cloud API token; or DC personal access token alone (Bearer)
```

The provider speaks the v2 REST API to both deployments and probes the one real
divergence (Cloud's `/search/jql` vs DC's `/search`) at runtime — the notes in
`daemon/src/tracker/jira.ts` document every Cloud/DC quirk. Jira has no repo
field, and a corporate Jira *project* is usually a team, not a service — so a
ticket's **component** names its repo (DRY-31): slugged lowercase with
spaces→dashes (`My Service` → `my-service`), falling back to the lowercased
project key when a ticket has none. Those slugs are what `DRYDOCK_REPOS_ROOT` /
`DRYDOCK_REPO_PATHS="my-service=~/work/my-service"` map to paths, and the
sidebar groups by them, so an `SRE` project splits into its services. A
multi-component ticket prefers a component with a configured path override.
Status: implemented but not yet exercised against a live Jira instance; the
verification checklist is in [docs/decisions/](docs/decisions/) (`ls docs/decisions`).

**Scope the pull (DRY-30).** Unscoped, "all open tickets" against a corporate
tracker is the whole instance. Two safeguards, both applied in the upstream
query (JQL / status params) — the tickets are never pulled, not pulled-then-hidden:

```bash
DRYDOCK_TRACKER_PROJECTS=SRE,SREREV,SREDESK    # default project scope for list + search
```

and **backlog-status tickets are excluded from the pull by default**. The
sidebar renders the scope as chips: host-default keys are fixed, extra project
keys can be added/removed per browser, and a `backlog` toggle opts the backlog
bucket back in — both persist per daemon host, alongside the layout. Leaving
`DRYDOCK_TRACKER_PROJECTS` unset keeps the old pull-everything behavior, fine
at fixture/home scale (the 2000-ticket backstop still applies either way).

Tokens never reach the browser — the shell only ever calls the daemon's
`/api/tracker/*`. Credentials live in `.env` (gitignored), never in the repo.

## Not in this PoC

Daemon API auth (see the warning under **Run it**), Tauri packaging, per-repo
theming, side-by-side diff review, embedded webview, Windows/ConPTY validation,
daemon-restart journaling, gemini-cli approval fallback, automated tests (the
curl checklist in
[docs/decisions/tracker-provider-checklist.md](docs/decisions/tracker-provider-checklist.md)
is the regression suite for now).
Tracked under [IDEA-3]'s other children.

## Targets

Windows desktop + home server + Android. **No macOS.** (PoC iterates on Linux PTY;
ConPTY parity is a separate verification.)

[IDEA-3]: switchyard IDEA-3
