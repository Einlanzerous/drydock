# Verification harnesses

The curls in `docs/decisions/` are the regression suite; these are the part of
that suite the curls can't express.

**Some of them run on every pull request** (DRY-146); see
[What CI runs](#what-ci-runs). The rest are run by hand. All of them are
**typechecked** in CI since DRY-80 — see [Running these](#running-these) — which
for the ones run by hand means the harness compiles, never that it still asserts
anything.

## What CI runs

The list is `ci.mts`, one line per harness, in four groups that run side by side:

| group | harnesses |
|---|---|
| `access` | `read-token`, `answer-token`, `start-prefix`, `login-rate`, `browser-origin`, `tool-history`, `tracker-cache-unit`, `ticket-brief`, `tracker-getticket`, `ticket-thread` |
| `sessions` | `agent-caption`, `permission-mode`, `hands-off`, `accept-edits`, `unattended-gates`, `mcp-gate`, `gate-lifetime`, `hook-settings`, `early-hooks`, `boot-during-exit`, `confirmed-stop`, `presence`, `health` |
| `ticket-runs` | `ticket-runs` |
| `run-endings` | `ticket-run-endings` |

It also runs the unit tests (`bun run --filter '@drydock/daemon' test`, files in
`daemon/test/`). No real `claude` runs: the harnesses with a real-CLI part run
with `STUB_ONLY=1`, and `tool-history` and `hook-settings` skip their parts that
compare against an older release. `ci.mts` fails on any other SKIP.

One group by hand, with a throwaway Postgres in `DRY106_DATABASE_URL`,
`DRY110_DATABASE_URL` and `DRY130_DATABASE_URL`, preferably in a container as for `ticket-runs.mts`:

```sh
(cd daemon && node --import tsx ../scripts/verify/ci.mts access)
```

**Still by hand**, and why:

| not in CI | why |
|---|---|
| every browser harness (`auth`, `sidebar`, `desk-*` and the others in `tsconfig.browser.json`) | needs a browser |
| `parent-plan-prompt`; the second tier of the `STUB_ONLY` ones | needs a real `claude` |
| `session-env` | written after the list; needs its line in `ci.mts` |
| `spawn-env`, `spawn-replay`, `run-result`, `worktree-reap`, `tracker-deadline`, `timings` | need daemons or proxies started by hand |
| `hook-origin`, `store-errors` | start or stop containers, and `hook-origin` binds the machine's own network addresses; neither has been tried on a runner |
| `container` | builds a multi-gigabyte image, runs the real `claude` in it and downloads from the npm registry |
| `deploy-probe`, `prod-restart`, `drift.sh` | the deploy, a systemd user manager, or a migration run that edits files in place |

Three groups:

- **The workspace store's partition harnesses (DRY-58)** — everything from
  [Setup](#setup) down, because the claims are about **latency and recovery**,
  not status codes. They start throwaway daemons and take a few minutes. Run
  them when touching `daemon/src/state/` or
  `shell/src/composables/layoutStore.ts`.
- **Which database errors cool down (DRY-116)** —
  [at the end](#which-database-errors-start-the-cooldown-dry-116). A throwaway
  daemon and Postgres, no browser, about two minutes. Run it when touching
  `guard` in `daemon/src/state/postgres.ts`.
- **The ticket brief (DRY-53)** — [next section](#the-ticket-brief-dry-53).
  In-process, no daemon, seconds. Run them when touching
  `daemon/src/tracker/`.
- **The tracker sidebar (DRY-55)** —
  [its own section](#the-tracker-sidebar-dry-55), with its own rig. A browser,
  about a minute. Run it when touching the sidebar's empty/outage states or
  `loadTickets` in `App.vue`. The scope row's backlog control has
  [a harness of its own](#the-backlog-control-dry-85) on the same rig — run
  both when touching which pulls a control is allowed to notice.
- **The tracker cache (DRY-72, DRY-84)** —
  [its own section](#the-tracker-cache-dry-72), with its own rig again (a
  counting stub tracker, since the claims are about upstream requests that
  didn't happen). A browser, about a minute and a half. Run it when touching
  `daemon/src/tracker/cache.ts`, either provider's `attachChildStats`, or the
  ticket poll's scheduling **or its visibility handling** in `App.vue` — DRY-84
  made those two one subject, because whether an entry is called stale now
  depends on whether anybody was polling it. **Run `sidebar.mts` too** — the two
  overlap on who reports a tracker outage, and DRY-72 moved that decision from
  the browser to the daemon. There is also an
  [in-process suite](#the-caches-own-semantics-in-process) for the cache's
  ordering and timing, which needs neither daemon nor browser and takes a second.
- **The tracker's own deadline (DRY-61)** —
  [its own section](#the-tracker-pulls-deadline-dry-61). Reuses DRY-72's
  counting stub, on its own ports and with the two deadlines set far apart. No
  browser, under a minute. Run it when touching either provider's `req()`,
  `daemon/src/tracker/deadline.ts`, or the shell's `LIST_TIMEOUT_MS` — those
  numbers are a pair, and the pairing is what decides whose error a user reads.
- **Expanding an epic (DRY-83)** —
  [its own section](#expanding-an-epic-to-its-children-dry-83). Reuses DRY-72's
  counting stub with `STUB_DORMANT_EPIC=1`. A browser, well under a minute. Run
  it when touching the sidebar's epic rows, `listEpicChildren`, `TicketQuery.parent`,
  or either provider's handling of it. **Run `tracker-cache.mts` too** — the
  stub is shared, and an epic added to it changes the child-stats counts that
  harness pins exactly.
- **Per-spawn env (DRY-66)** —
  [its own section](#per-spawn-env-on-post-apisessions-dry-66). A throwaway
  daemon, no browser, seconds. Run it when touching `daemon/src/spawn-env.ts`,
  the spawn route's body handling, or `INHERITED_SESSION_MARKERS` — the last of
  which now has two readers, since the route refuses what the supervisor strips.
- **A run's output over HTTP (DRY-63)** —
  [its own section](#a-runs-output-over-http-dry-63). A throwaway daemon, no
  browser, about a minute. Run it when touching the `/transcript` or `/file`
  routes, `PtySession.transcript()`/`stripAnsi`, or anything that changes when a
  session leaves the registry — the route can only answer for a session the
  sweep has not cleared.
- **A prod deploy keeps the sessions (DRY-87)** —
  [its own section](#a-prod-deploy-keeps-the-sessions-dry-87). Owns its own
  systemd unit; no browser, about thirty seconds. Run it when touching
  `deploy/drydock-daemon.service` or `deploy/install-prod.sh`.
- **The deploy's health check (DRY-81)** —
  [its own section](#the-deploys-health-check-dry-81). Two throwaway daemons it
  starts itself; no browser, no systemd, about a minute. Run it when touching
  the tail of `deploy/install-prod.sh`, and **whenever `/api/sessions` changes
  what it answers an anonymous caller** — that status code is the whole premise,
  and this file asserts it directly rather than assuming it.
- **A session's first output (DRY-79)** —
  [its own section](#a-sessions-first-output-dry-79). A throwaway daemon, no
  browser, under a minute. Run it when touching `PtySession.spawn` / `adopt` /
  `seedScrollback`, `SupervisorLink`'s handshake, or the order in which
  `supervisor/main.ts` spawns its PTY and binds its socket.
- **Reaping finished worktrees (DRY-90)** —
  [its own section](#reaping-finished-worktrees-dry-90). Two harnesses on one
  fixture: `worktree-reap.mts` (a throwaway daemon and the DRY-72 stub tracker,
  no browser, fifteen seconds) for the policy, and `worktree-reap-ui.mts` (a
  browser too, about a minute) for which GESTURE is allowed to trigger it. Run
  both when touching `daemon/src/worktree.ts`, `daemon/src/worktree-reaper.ts`
  or either worktree route; run the second in particular when touching the close
  paths in `App.vue`, because the one thing that must never delete a worktree is
  DRY-60's automatic sweep and the only thing keeping it out is which function
  the call sits in.
- **The agent's pre-filled prompt (DRY-88)** —
  [its own section](#the-agents-pre-filled-prompt-dry-88). A browser, a
  throwaway daemon and a stub CLI on its PATH; about a minute. Run it when
  touching when a spawned CLI is judged ready to be typed at
  (`scheduleInitialInput` / `paintsSomething`), whether the prompt is submitted
  (`flushInitialInput`), or `spawnWorkspace` in `App.vue`.
- **Where a spawned window lands (DRY-93)** —
  [its own section](#where-a-spawned-window-lands-dry-93). A browser, a
  throwaway daemon and the same stub CLI as DRY-88; about three minutes. Run it
  when touching `spawnFresh` / `spawnWorkspace` / `watchRun` in `App.vue`,
  `setLayout` / `add` / `computeRects` in `useWindowManager.ts`, or anything
  else that decides what a new window does to the desk that is already there.
- **Reloading the desk (DRY-101)** —
  [its own section](#reloading-the-desk-dry-101). Two browsers standing in for two
  devices, a throwaway daemon and the DRY-88 stub CLI; about ten minutes a tier, and
  **run it on both** — only the database tier can fail its first three sections. Run
  it when touching `reconcile` / `workspacePairs` / `claimedShellIds` /
  `doRefreshHistory` / `dismissTombstone` in `App.vue`, `closedOnPurpose`,
  `promoteToWorkspace`, the `/kill` route, `SessionHistoryRecorder.dismissed`,
  `companionOf` anywhere, or the replay path in `TerminalPane.vue` /
  `PtySession.attach`.
- **The tombstone's resume button (DRY-62)** —
  [its own section](#the-tombstones-resume-button-dry-62). A browser and a
  throwaway Postgres, about a minute. Run it when touching
  `daemon/src/transcripts.ts`, the history route, or either half of the resume
  gate.
- **Clearing finished sessions (DRY-60)** —
  [its own section](#clearing-finished-sessions-dry-60). A browser, about two
  minutes. Run it when touching `sweepFinished` / `mayClear` / `clearSession` in
  `App.vue`, `isFinished` in `runState.ts`, or anything that changes when a
  window is removed.
- **Who may use the daemon (DRY-27)** —
  [its own section](#who-may-use-the-daemon-dry-27). Three daemons, three vite
  servers, a throwaway Postgres and a browser; about a minute. Run it when
  touching `daemon/src/auth/`, the route guard in `server.ts`, or
  `shell/src/lib/auth.ts`.
- **The permission gate's action row (DRY-78)** —
  [its own section](#the-permission-gates-action-row-dry-78). A browser, about a
  minute; no daemon config beyond a spare port. Run it when touching
  `GatePanel.vue`, or the rail's `measureGateRoom` / anything that changes the
  panel's width, height or anchoring.
- **The ticket panel's comment thread (DRY-76)** —
  [its own section](#the-ticket-panels-comment-thread-dry-76). Two harnesses:
  `ticket-thread.mts` (its own stub tracker and its own daemons, no browser,
  ~15 seconds) for what the route hands over from **both** providers, and
  `ticket-panel.mts` (a browser, about a minute) for what the panel then says.
  Run both when touching `/api/tracker/ticket/<KEY>`, `getTicket` in
  `shell/src/lib/tracker.ts`, or the thread block in `TicketDetail.vue`; run the
  first when touching either provider's `getTicket`.
- **The terminal's clipboard keys (DRY-71)** —
  [its own section](#the-terminals-clipboard-keys-dry-71). A browser, about
  30 seconds; no daemon config beyond a spare port. Run it when touching
  `attachClipboardKeys` in `TerminalPane.vue`, anything else that reaches
  `attachCustomKeyEventHandler`, or an xterm bump — the keymap this depends on
  is xterm's, and it is what decides whether paste reaches the browser at all.

## The frontend quality pass (DRY-105)

Firefox, not Chromium: it is the estate's primary browser (CLAUDE.md, "Browser
target"), and `<dialog>`, `prefers-reduced-motion` and IME behaviour are exactly
where engines differ. `bunx playwright install firefox` once. The rig is a
throwaway daemon on `:4398` with `DRYDOCK_TRACKER=fixture` and a vite on `:5398`,
both in the header of the harness.

```sh
node --import tsx scripts/verify/a11y-firefox.mts
```

| harness | what it holds down |
|---|---|
| `a11y-firefox.mts` | JetBrains Mono is self-hosted and nothing is requested from Google; `color-scheme: dark`; a looping animation computes to `none` under reduce and still runs without it; Ctrl+K opens a real modal `<dialog>` with focus inside and Esc closes it through App.vue; and an Enter that is `isComposing` or `keyCode 229` activates nothing on the palette, the sidebar project key or the sidebar search, each with a plain-Enter positive control. The two deny-reason fields need a raised gate, so they are covered through the shared `isPlainEnter` only. Against `origin/main`'s `shell/src` it reports **3 FAILED** (font, scheme, motion) and then times out waiting for a dialog that is not there. |

## Running these

Everything in this directory is TypeScript run through `tsx`, and every
invocation below has the same shape:

```sh
(cd daemon && node --import tsx ../scripts/verify/<name>.mts)
```

The `cd daemon` is now convention rather than necessity. `tsx` used to be a
**daemon**-workspace dependency only, so `node --import tsx` did not resolve
from the repo root at all; DRY-80 made it a root devDependency too (the launcher
needs it — see the note in `scripts/up.mts`), so `node --import tsx
scripts/verify/<name>.mts` from the root works identically. The blocks below
keep the subshell form because every harness's own header comment gives it, and
because a subshell means the whole section still copy-pastes in sequence.

The browser harnesses need Playwright. The library itself is an ordinary
devDependency now (DRY-80) — `bun install` at the repo root is enough — but the
browser binary is not: Bun doesn't run untrusted packages' install scripts, so
nothing downloads ~150MB of Chromium behind your back. Once per machine:

```sh
bunx playwright install chromium
```

If a launch fails with "Executable doesn't exist", that is the line you missed.

**These are typechecked in CI, and that proves almost nothing.** `bun run
typecheck:scripts` (the `scripts typecheck` step in `pr-checks.yml`) runs two
projects — `scripts/tsconfig.json` for the Node half and
`scripts/tsconfig.browser.json` for the Playwright half, split so that daemon
source reached by the in-process harnesses is never checked under the DOM lib as
well as its own. **Both always run**, and the exit code is the worse of the two:
joining them with `&&` means a failure in the first hides the second entirely,
so you fix everything you were shown, push, and meet a second wave. That was a
real off-by-two while this was being written — seven errors reported where there
were nine. Between them they hold down what tsc can see: that a harness
compiles, that it agrees with the daemon's own `SessionInfo` / `SessionRecord` /
`Ticket` (imported through `api.mts` rather than re-declared) and with each
proxy's own `/__state` shape (imported from the proxy, likewise), and that the
DOM calls in a `page.evaluate` body are real. It cannot see a selector, or an
assertion that has quietly stopped discriminating. Everything in
[Making sure a harness still discriminates](#making-sure-a-harness-still-discriminates)
is still done by hand and still the part that matters.

**A `page.evaluate` body may not bind a NAME to a function.** `tsx`'s esbuild
transform wraps name-bound functions in a `__name(...)` helper (keepNames), and
Playwright ships an evaluate body to the browser as source, where that helper
doesn't exist — so `const q = (s) => …` inside a body fails as
`ReferenceError: __name is not defined` from inside the page, pointing at a line
that reads perfectly well. An anonymous inline arrow crosses intact, which is
what makes the rule look optional.

Passing the body as a STRING also dodges it, and `auth.mts`,
`backlog-toggle.mts` and `clipboard.mts` take that route — but a string is
opaque to tsc, so it buys the workaround by giving up exactly the checking this
directory was converted for. Prefer writing the helper out: `sidebar.mts` and
`epic-children.mts` spell `document.querySelector` in full for that reason, and
`surface.mts` swapped a `get:` accessor for a `value:`. Verbosity is the cheaper
price.

**So the gate's coverage is uneven, and worth knowing per file.** `clipboard.mts`
is the extreme: all six of its page bodies are template strings, ~69 of its 548
lines, so it compiles under either project without a single DOM reference for
tsc to check — it passes, and that fact says almost nothing. Converting those
bodies is a job for whoever next touches DRY-71's harness, since several of them
interpolate values (`${FRAME_JS(dir)}`) and would need to become functions
taking arguments rather than a mechanical unquoting.

`drift.sh` is the one file here that isn't TypeScript, and that is a decision
rather than an oversight (DRY-80, trap 5): it is `docker exec` and `psql` and
heredoc SQL end to end, so the parts a type system would check are the parts it
doesn't have. It stays shell.

## The ticket brief (DRY-53)

```sh
(cd daemon && node --import tsx ../scripts/verify/ticket-brief.mts)
(cd daemon && node --import tsx ../scripts/verify/tracker-getticket.mts)
```

Both run from `daemon/` because that's where `tsx` resolves from in this
workspace. They need no credentials and touch no network.

| harness | what it holds down |
|---|---|
| `ticket-brief.mts` | What a spawned agent actually receives. Claude Code truncates a SessionStart hook's `additionalContext` past **10000 characters** and says nothing about it (measured, v2.1.220), so the brief is budgeted rather than concatenated: the thread keeps a reserve a long description can't eat, the newest comment is never dropped, and every truncation is announced. |
| `tracker-getticket.mts` | Stub Jira and Switchyard instances, asserting on the requests each provider makes. Switchyard's single-ticket GET returns a bare `parent_id` where the list endpoint hydrates `parent`; Jira pages the `comment` field oldest-first, so a short page is the wrong end of the thread. Neither shape is reachable against the live tracker here. |

Why a harness and not curl: the failure is silent by construction. The daemon
sends a complete brief, the hook returns 200, and the agent quietly never sees
the part that fell off the end — which is exactly how the first cut of DRY-53
passed inspection while delivering none of its comments.

## The tracker sidebar (DRY-55)

Self-contained — its own daemon, proxy and vite, so touching the sidebar
doesn't mean standing up the workspace-store rig below. From the repo root:

```sh
bunx playwright install chromium             # once per machine; see "Running these"

(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5375 DRYDOCK_PORT=4374 DRYDOCK_HOST=127.0.0.1 DRYDOCK_TRACKER=fixture \
   DRYDOCK_STATE_FILE=/tmp/dry55-state.json node --import tsx src/index.ts &)
(cd daemon && node --import tsx ../scripts/verify/proxy-tracker.mts &)   # :4375 → :4374
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4375 bunx vite --port 5375 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/sidebar.mts)
```

| harness | what it holds down |
|---|---|
| `sidebar.mts` | A tracker outage names itself. Before DRY-55 a first load with the tracker down rendered "No tickets match." — true of a healthy tracker with nothing in scope, and with the scope chips (DRY-30) in the same panel it reads as a filter you got wrong rather than an outage. Asserts the empty case, the **stale** case, the **hang** case and a shell newer than its daemon separately, plus that all of them end without a reload. |

The hang case is the one worth explaining. A tracker that refuses connections
fails fast; a tracker that accepts and then goes silent doesn't fail at all, so
nothing rejects and the catch that powers every other assertion here never runs:
the pull just never settles, the sidebar keeps saying "No tickets match.", and
its spinner stays latched because `finally` never runs either. The pull's own
budget (`LIST_TIMEOUT_MS`, `shell/src/lib/tracker.ts` — 15s since DRY-61) is the
only thing that ends it. **And the daemon's own deadlines cannot rescue this
one**, which is why the case still belongs to the browser after DRY-72 and
DRY-61 gave the daemon two of them: the proxy holds the BROWSER's request, so
the daemon never sees a request to give up on. Same lesson as the workspace
store's, one surface over — see the section below.

Why a browser and not curl: `curl /api/tracker/tickets` returns a 502 with a
perfectly clear error body, which is the exact state in which this shipped. The
claim is about what the sidebar SAYS, and only a rendered page can tell "we
couldn't ask" from "we asked and there are none".

Why a second proxy rather than a mode on `proxy-http.mts`: that one breaks the
state store, and the two outages are independent conditions — sharing it would
mean a path parameter on a harness three other scripts depend on.

### The group header's tooltip (DRY-77)

Same rig as `sidebar.mts`; the proxy isn't exercised, so pointing `SHELL_URL`
at a vite that talks to a fixture daemon directly works too.

```sh
(cd daemon && node --import tsx ../scripts/verify/group-title.mts)
```

| harness | what it holds down |
|---|---|
| `group-title.mts` | A repo group header says what a click does, and while a filter is active says the filter holds it open — the sentence DRY-75 gave the epic row and not the group above it. Asserts the unfiltered title, the filtered one, that a click during the filter leaves the group open with the same copy, and that clearing the filter takes the qualifier back off. Against the unpatched `TrackerSidebar.vue` it reports **5 FAILED** (every title check reads `null`). |

### The backlog control (DRY-85)

Same rig — daemon, proxy and vite exactly as above — so run it beside
`sidebar.mts` rather than standing anything else up. Run from `daemon/`, which
is where `tsx` is installed:

```sh
(cd daemon && node --import tsx ../scripts/verify/backlog-toggle.mts)
```

| harness | what it holds down |
|---|---|
| `backlog-toggle.mts` | The scope row's backlog control is a switch, and it does not dim on a pull nobody asked for. `refreshingTickets` was set by every pull, so the control disabled and greyed on the 20s poll's cadence — announcing a fetch nobody started and nothing was waiting on. Asserts the background poll leaves it (and the header's spinner) alone, that a scope change still locks it, that the lock clears, and that the switch is still a real `<input type=checkbox>` underneath. |

Two things about it are deliberate and easy to undo.

**It waits for the real 20s poll.** Synthesising a background pull — firing a
visibility wake, say — exercises a different entry point into the same function
and leaves the reported symptom unobserved. The ticket's claim is about *every*
poll, so the poll is what it watches, and that is most of the run's ~45s.

**It parks the pull rather than sampling.** Against the fixture tracker a pull
settles in single-digit milliseconds, so "was the control disabled while it ran"
is a race the harness loses: it samples after the window shut, prints a clean
pass, and does so just as happily against the bug. `hang` gives that window a
beginning and an end, and every "during a pull" check asserts `held > 0` from
the proxy alongside, so a check cannot pass because nothing was in flight.

Confirm it discriminates by pointing it at the unpatched shell (stash the two
files and let vite reload) — it fails 5 of 19, including all three symptoms the
ticket names. It reports them rather than throwing: the toggle is clicked by its
**label**, which both builds have, because a harness that dies on a missing
selector half way through is one you cannot read the discrimination off.

## The tracker cache (DRY-72)

Also self-contained, and it needs a tracker the daemon can really talk to —
`stub-tracker.mts`, a Switchyard-shaped origin that **counts what arrives**.
That counter is the whole point: every claim here is about requests that didn't
happen, and `curl /api/tracker/tickets` returns the same 200 with the same body
whether the daemon answered from memory or spent six seconds re-walking a
corporate Jira. Which is the state the bug shipped in.

```sh
bunx playwright install chromium             # once per machine; see "Running these"

(cd daemon && node --import tsx ../scripts/verify/stub-tracker.mts &)    # :4386, counting
(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5385 DRYDOCK_PORT=4385 DRYDOCK_HOST=127.0.0.1 \
   DRYDOCK_TRACKER=switchyard DRYDOCK_SWITCHYARD_URL=http://127.0.0.1:4386 \
   DRYDOCK_TRACKER_PROJECTS=DRY \
   DRYDOCK_TRACKER_CACHE_MS=4000 DRYDOCK_TRACKER_CHILD_STATS_CACHE_MS=60000 \
   DRYDOCK_TRACKER_STALE_AFTER_MS=5000 DRYDOCK_TRACKER_WATCH_GAP_MS=2500 \
   DRYDOCK_TRACKER_REQUEST_TIMEOUT_MS=3000 \
   DRYDOCK_DATABASE_URL= DRYDOCK_STATE_FILE=/tmp/dry72-state.json \
   DRYDOCK_SESSIONS_DIR=/tmp/dry72-sessions node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4385 bunx vite --port 5385 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/tracker-cache.mts)
```

| harness | what it holds down |
|---|---|
| `tracker-cache.mts` | Six concurrent pulls cost ONE fan-out upstream, not six. The child-stats query — the unbounded half, since it spans every status — doesn't repeat with each list refresh. A 2500ms tracker doesn't make a 2500ms sidebar, while Refresh still overrules the cache and waits. A dead tracker leaves the daemon serving last-good with `stale` set (200, not 502) while a key it has never fetched still 502s. Sections (j) and (l) add DRY-84: nine seconds of not refreshing is an outage or isn't depending on whether anybody was ASKING, and a tab that stops polling doesn't come back to a notice. And the surface sections re-prove DRY-55 end-to-end. |

**Turn the TTLs down, and the harness insists on it.** 20s is the right default
and a terrible test — the same trap DRY-49's timeout and DRY-60's sweep delay
have — so section (c) measures the TTL it actually observes and fails if it took
15s or more, rather than passing by waiting. `DRYDOCK_TRACKER_STALE_AFTER_MS`
(DRY-84) is the same story one knob over: the shipping window is 60s, the rig
runs it at 5s, and section (j)'s second half is what fails if the rig left it at
the default — a run that waited a minute out would prove nothing about either
half of it.

`DRYDOCK_TRACKER_WATCH_GAP_MS` beside it is **not** optional and is not merely
"turned down". Unset, the gap derives at a floor of 30s — deliberately above the
shell's 20s poll, so that a host tuning the window can't switch the age test off
by arithmetic — and a floor of 30s makes section (j)'s nine-second silence look
like somebody watching. The rig states 2.5s because everything here runs inside
a second or two, and the harness's own HTTP polls (every 300ms) are what stand
in for a tab. One consequence worth knowing while reading a run: under this rig
the BROWSER's 20s poll is longer than the gap, so the page in sections (k) and
(l) can never show an age-stale marker — every one of its own polls restarts the
clock. That is why the age claims are made over `pull()` and the surface claims
are made over failures.

**Section (l) fakes the hidden tab; it must not background the real one.**
Chromium throttles a background tab's timers to about once a minute, so hiding
the headless page for real measures the browser's throttler rather than the
poll (DRY-60 trap 1). It shadows `document.visibilityState` with a data property
and fires `visibilitychange`, and it asserts the premise — zero upstream
requests while hidden — rather than assuming the tab went quiet.

The rig deliberately does NOT reuse `proxy-tracker.mts`. That one sits between
the *browser* and the daemon, so it can break `/api/tracker/tickets` but can
never see what the daemon does upstream — which is the only place any of these
claims live. Different position, different question, different file.

Sections (e), (g) and (k) are **guards, not discriminators**: they pass against
an uncached daemon too, because the contract they check is supposed to hold in
both worlds. Don't read their green as evidence the cache works.

### The cache's own semantics (in-process)

```sh
(cd daemon && node --import tsx ../scripts/verify/tracker-cache-unit.mts)
```

No daemon, no browser, about a second. It covers what the end-to-end run is a
poor instrument for — ordering and timing inside one class: that a forced refresh
returns data taken *after* the call rather than joining a flight that predates
it, that an un-refreshed list is eventually called stale with nothing having
failed, that a flight throwing synchronously doesn't wedge its key forever.
Through HTTP those are minute-long waits and races; here they're a stub fetch and
TTLs in tens of milliseconds.

Section (m) is arithmetic rather than behaviour, and deliberately: the property
it pins — that the watch gap clears the interval its client polls at AND stays a
TTL under the staleness window — takes thirty seconds of polling to observe
behaviourally and two comparisons to check. Both sides are asserted because each
is a different bug and they pull in opposite directions: under the poll interval
every ordinary poll reads as a hole and the age test can never fire; over the
window minus a TTL, a hide shorter than the gap is counted as attention and the
wake raises the notice with nothing wrong. The windows where they cannot both
hold are refused at boot (`staleWindowError`), which the same section calls
directly — standing a daemon up to read one sentence is a minute per case.

**Read (g) and (l) as one test.** They are the same 200ms of a list not being
refreshed; the only difference is whether the harness keeps calling `get`
during it, and that has to be the difference between a notice and silence
(DRY-84). Either section alone is satisfied by a cache that is simply wrong in
the other direction — one that never reports, or one that reports on a clock
nobody was watching.

To confirm IT discriminates, revert a fix and watch the matching section fail:

| revert | expect |
|---|---|
| in `refresh`, replace the `e.refreshing` block with a bare `return e.refreshing` | (c) `calls=2`, (d) `+0` — Refresh silently returns a pre-click snapshot |
| in `start`, go back to `e.refreshing ??= (async () => { … finally { e.refreshing = undefined } })()` with `fetch()` called **directly inside** that IIFE | (h) `GEN-0` — the key never refreshes again |
| in `staleReason`, measure the age from `e.at` instead of `e.watchedSince` (the pre-DRY-84 clock) | 2 failures in (l), and the first one prints the reported symptom verbatim: `no successful refresh in 202ms` over an entry nobody had asked about |
| drop `WATCH_GAP_FLOOR_MS` from the derivation in the constructor, leaving `staleAfterMs / 2` | (m) `15000ms vs a 20000ms poll` — the age test is off for any host that turned the window down, which is the shape a behavioural test would need half a minute to reach |
| in `staleWindowError`, compare `gap` against the window instead of `gap + ttlMs` | (m) `a 45s window is refused` flips to accepted — the pair that boots and then raises the notice on a wake, because a healthy cycle spends a TTL before the hide even starts |

**The second one has a trap in it, and it caught me.** Wrapping the *existing*
`this.run(...)` in a try/finally does NOT reproduce the bug and section (h) passes
cleanly against it: `run` is an `async` method, so calling it never throws
synchronously, and the `finally` therefore always lands in a microtask. The bug
needs `fetch()` invoked directly in the IIFE body, where a synchronous throw runs
the `catch` and `finally` before the caller has assigned the handle. A revert that
keeps the async indirection is a revert that isn't one.

### Making sure this one still discriminates

The config knob gives you the pre-DRY-72 daemon exactly — restart it with the
caches off and the deadline out of reach:

```sh
DRYDOCK_TRACKER_CACHE_MS=0 DRYDOCK_TRACKER_CHILD_STATS_CACHE_MS=0 \
  DRYDOCK_TRACKER_REQUEST_TIMEOUT_MS=600000 \
  DRYDOCK_TRACKER_LIST_TIMEOUT_MS=0           # …rest of the env as above
```

The last line was added by DRY-61 and is not optional: that ticket gave the
daemon a SECOND deadline, on the whole pull, which the rig above doesn't set and
therefore gets at its 10s default. Leave it in and the hang case ends at 10s
instead of never — the pre-DRY-72 daemon this recipe is supposed to reproduce
would still be waiting, and (h) would report a different number than the one
below.

Expect **18 failures**, and expect the numbers to be the diagnosis: six pulls
becoming `18 upstream requests`, one pull taking `7532ms against a 2500ms
tracker`, and the hang case never answering at all (`0 after 30001ms` — the
probe's own budget, which is why `pull()` carries one). Three of the eighteen
are section (j)'s stalled half, which has nothing to report when there is no
cache to go stale — `never in 12s`.

DRY-84 needs its own revert, because an uncached daemon can't reach the bug at
all. In `staleReason` (`daemon/src/tracker/cache.ts`), measure the age from
`e.at` rather than `e.watchedSince` and restart the daemon: expect **4
failures** — (d), (j) and two in (l) — and expect the last of them to print the
ticket's own screenshot back at you, `no successful refresh in 9s — the list on
screen is 9s old`, over a tab that had simply stopped polling. Section (d) is in
that list by accident and worth keeping there: it sleeps six seconds with nobody
asking and then asserts nothing is stale, which is the same claim by a different
route.

## The tracker pull's deadline (DRY-61)

Reuses DRY-72's counting origin (`stub-tracker.mts`) on its own ports, because
the claim is again about what the daemon does UPSTREAM — how long it holds a
tracker request open, and how many it holds at once. No browser: nothing here is
a rendering question.

**The rig's whole point is that the two deadlines are far apart.** DRY-72's rig
sets the per-request backstop to 3s and its pull is one request long, so a pull
that dies at its request deadline and a pull that dies at its operation deadline
land on the same millisecond — that rig cannot tell them apart, and its hang
case passes against this bug. Here the operation deadline is 3s and the request
backstop 8s, so the clock says which one ended the pull.

```sh
(cd daemon && STUB_PORT=4396 node --import tsx ../scripts/verify/stub-tracker.mts &)
(cd daemon && DRYDOCK_PORT=4395 DRYDOCK_HOST=127.0.0.1 \
   DRYDOCK_TRACKER=switchyard DRYDOCK_SWITCHYARD_URL=http://127.0.0.1:4396 \
   DRYDOCK_TRACKER_PROJECTS=DRY \
   DRYDOCK_TRACKER_CACHE_MS=1000 DRYDOCK_TRACKER_CHILD_STATS_CACHE_MS=1000 \
   DRYDOCK_TRACKER_REQUEST_TIMEOUT_MS=8000 DRYDOCK_TRACKER_LIST_TIMEOUT_MS=3000 \
   DRYDOCK_DATABASE_URL= DRYDOCK_STATE_FILE=/tmp/dry61-state.json \
   DRYDOCK_SESSIONS_DIR=/tmp/dry61-sessions node --import tsx src/index.ts &)

(cd daemon && node --import tsx ../scripts/verify/tracker-deadline.mts)
```

| harness | what it holds down |
|---|---|
| `tracker-deadline.mts` | A partitioned tracker (accepts, then silence) is answered on the daemon's OPERATION clock, not `requests × request-backstop`, and the 502 names the tracker and the deadline rather than saying "signal timed out". A tracker that is merely SLOW — every request succeeding well inside its own budget — is bounded too, which is the case a per-request timeout structurally cannot reach. With a list already cached, blowing the deadline costs the refresh and not the sidebar: 200, rows intact, `stale` set. Upstream sockets stop piling up wave on wave, which is the half the browser cannot see. And the palette's search — the one tracker route with no cache in front of it, so its message is read directly — is bounded under its own name rather than reporting itself as a ticket list. |

Turn the deadlines down, and the harness insists on it: the shipping values (10s
operation, 20s request) are correct in prod and useless here, so it reads both
from the environment (`LIST_TIMEOUT_MS`, `REQUEST_TIMEOUT_MS`, defaulting to the
rig above) and **exits 2 rather than running** if the operation deadline isn't
1-5s with a backstop at least twice it. Same trap as DRY-49's timeout and
DRY-72's TTLs — a harness that passes by waiting is not a harness.

Two checks are **guards, not discriminators**, and say so where they stand:
"a 502, not a hang" in (a) — the pre-fix daemon 502s too, just five seconds
later — and "no socket is left behind" in (d), which holds down a different way
to fail (giving up on the promise while leaving the socket open) but passes
either way. Don't read their green as evidence.

The harness mints a **fresh project scope per pull**, and that is load-bearing
rather than tidy. DRY-72 single-flights per cache key, so N pulls of the same
query already share one upstream fan-out — written against a single key, section
(d) would measure single-flight working and report it as this fix.

### Making sure this one still discriminates

The knob gives you the pre-DRY-61 daemon exactly. Restart it with the operation
deadline off and everything else unchanged:

```sh
DRYDOCK_TRACKER_LIST_TIMEOUT_MS=0    # …rest of the env as above
```

Leave the harness's own `LIST_TIMEOUT_MS` alone — it stays 3000. Those variables
tell it what the daemon's deadlines are *supposed* to be; here it is measuring
one that has been taken away, and zeroing it too would only make it refuse to
run.

Expect **9 failures**, and expect the numbers to be the diagnosis: the hung pull
answering `8005ms` against a 3000ms deadline, its message reading
`TimeoutError: The operation was aborted due to timeout` instead of naming
Switchyard, a slow-but-healthy tracker answering `200` at `6322ms` with nothing
marked stale, wave 2 landing on top of wave 1 — `8 in flight during wave 1, 16
during wave 2` — and the palette's search giving up on the same 8s request clock
under the same anonymous message.

## Expanding an epic to its children (DRY-83)

Same counting stub as DRY-72, with a second epic switched on: `DRY-10`, whose
children are all in the backlog bucket the sidebar's pull excludes. That is the
shape the whole ticket is about — the epic arrives (providers exempt epics from
the exclusion, DRY-13), the work under it does not, and before DRY-83 the row
went inert with "no children to expand here".

`STUB_DORMANT_EPIC=1` is **opt-in**, and must stay that way: every epic in the
set costs one more child-stats request, and `tracker-cache.mts` asserts
`children <= 1` exactly.

```sh
bunx playwright install chromium             # once per machine; see "Running these"

(cd daemon && STUB_PORT=4396 STUB_DORMANT_EPIC=1 node --import tsx ../scripts/verify/stub-tracker.mts &)
(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5395 DRYDOCK_PORT=4395 DRYDOCK_HOST=127.0.0.1 \
   DRYDOCK_TRACKER=switchyard DRYDOCK_SWITCHYARD_URL=http://127.0.0.1:4396 \
   DRYDOCK_TRACKER_PROJECTS=DRY \
   DRYDOCK_TRACKER_CACHE_MS=4000 DRYDOCK_TRACKER_CHILD_STATS_CACHE_MS=60000 \
   DRYDOCK_TRACKER_REQUEST_TIMEOUT_MS=3000 \
   DRYDOCK_DATABASE_URL= DRYDOCK_AUTH_PASSWORD= DRYDOCK_MULTI_USER= \
   DRYDOCK_STATE_FILE=/tmp/dry83-state.json \
   DRYDOCK_SESSIONS_DIR=/tmp/dry83-sessions node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4395 bunx vite --port 5395 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/epic-children.mts)
```

**Clear `DRYDOCK_DATABASE_URL` and `DRYDOCK_AUTH_PASSWORD` explicitly**, as
above. `env.ts` walks up from cwd and a dev checkout's `.env` has both, so a
throwaway daemon otherwise answers 401 to the whole harness and writes workspace
rows into the database your real desk is using. Real env wins, and an exported
empty string counts as set.

| harness | what it holds down |
|---|---|
| `epic-children.mts` | An epic with no children in the pull can still be expanded, and expands to its OPEN children — not its closed ones, and not by touching the backlog toggle, which is the control that widens the pull. Fetched rows survive a filter that matches only them (they go through `groupTickets`, so anything filtering off the pull alone deletes them), and a filter must not fan out one child query per epic per keystroke — measured on UPSTREAM counts, because the daemon's cache hides it from the route. An epic the pull already covers issues no query at all. Refresh reaches the expanded epic (forced past that cache, or it re-reads the memory that made it stale) **and the rows never leave the screen while it does** — sampled across the refresh, since a check that reads once at the end lands after they are back. |

`DRY-13` in the stub is a closed child, deliberately: expandability is derived
from `childStats.total - done`, so an epic with a done child is what tells that
apart from a plain `total > 0`.

To see it discriminate, restore just the shell half — the daemon route stays, so
what's under test is the sidebar having no way to ask, which is the actual bug:

```sh
git show main:shell/src/components/TrackerSidebar.vue > shell/src/components/TrackerSidebar.vue
git show main:shell/src/lib/tracker.ts > shell/src/lib/tracker.ts
```

Expect **10 failures**, and expect the row's own tooltip to be one of them
(`DRY-10 — no children to expand here`). The backlog-toggle check passes either
way on purpose: it is a guard on something that must not change, not a
discriminator. Restore with `git checkout -- shell/` — note the redirect above
writes the worktree without staging, unlike `git checkout <ref> -- path`, which
stages the revert and will sweep it into the next commit.

**Section (d) was vacuous when first written, and it is worth knowing how.** It
typed a term matching only the fetched children — which, before the fix, emptied
the sidebar of epic rows entirely, because `groups` is built from the filtered
list. Nothing can fan out from rows that are not rendered, so the check passed
against a fan-out AND against the bug that deleted the rows it had just typed
for. Any assertion on this surface has to keep epic rows on screen first.

## Desk chrome (DRY-82)

The same counting stub as DRY-72 and DRY-83, with `STUB_DORMANT_EPIC` **off** —
this file wants the plain set, where `DRY-3` is a closed child. That is the
ticket the sidebar's pull structurally cannot contain (`open=true`), so it is
what proves the out-of-scope lookup reaches `/api/tracker/search` rather than
filtering the loaded list.

The TTLs are turned right UP here, which is the opposite of every other tracker
harness and deliberate: the claim is that a view filter costs the tracker
nothing, so the 20s poll must be answered from the daemon's memory or every
count is noise.

**The daemon must not give up before the round is over**, and section (f) is
wrong if it does — so BOTH of its deadlines are pushed out of reach here
(`DRYDOCK_TRACKER_REQUEST_TIMEOUT_MS=120000`, and since DRY-61
`DRYDOCK_TRACKER_LIST_TIMEOUT_MS=120000`, which otherwise takes its 10s
default). Load-bearing in both directions. Shorter than the shell's own 15s
budget — as both daemon defaults are — and a silent stub reaches the browser as
a prompt 502, so the shell's deadline is never exercised at all. Longer, but
still inside the round, and the daemon gives up partway through, which unwedges
the shell for free and makes the wedge check pass against the bug it exists for.
Measured at 30s: it did.

```sh
bunx playwright install chromium             # once per machine; see "Running these"

(cd daemon && STUB_PORT=4383 node --import tsx ../scripts/verify/stub-tracker.mts &)
(cd daemon && DRYDOCK_PORT=4382 DRYDOCK_HOST=127.0.0.1 \
   DRYDOCK_TRACKER=switchyard DRYDOCK_SWITCHYARD_URL=http://127.0.0.1:4383 \
   DRYDOCK_TRACKER_PROJECTS=DRY \
   DRYDOCK_TRACKER_CACHE_MS=60000 DRYDOCK_TRACKER_CHILD_STATS_CACHE_MS=60000 \
   DRYDOCK_TRACKER_REQUEST_TIMEOUT_MS=120000 DRYDOCK_TRACKER_LIST_TIMEOUT_MS=120000 \
   DRYDOCK_DATABASE_URL= DRYDOCK_MULTI_USER= \
   DRYDOCK_AUTH_PASSWORD=dry82-throwaway DRYDOCK_AUTH_USER=alexandra.dodson-admin \
   DRYDOCK_STATE_FILE=/tmp/dry82-state.json \
   DRYDOCK_SESSIONS_DIR=/tmp/dry82-sessions node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4382 bunx vite --port 5382 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/desk-chrome.mts)
```

**Clear `DRYDOCK_DATABASE_URL` explicitly**, and see the note under DRY-83's rig
for what happens if you don't. `DRYDOCK_AUTH_PASSWORD` is the exception here: it
is SET rather than cleared, and it is load-bearing. The header's account name /
`Sign out` pair only renders when there is an account to name, and that pair is
one of the five things the ticket lists as resizing `.controls` — measure the
signed-out desk and section (b) measures the narrowest that cluster ever gets,
which is the one posture where the overlap it checks for cannot happen. That is
exactly how the first cut passed against 25px of overlap at 1100 and 95px at
960. The harness signs in if it finds the door, so nothing else about the rig
changes; override with `DESK_PASSWORD` / `DESK_ACCOUNT` if you change them here.

**`DRYDOCK_AUTH_USER` is load-bearing for the same reason and was the second
half of the same mistake.** The daemon's default is `owner` — five characters,
about a third of the cap `.whoami` puts on that element — so a header measured
with it says nothing about the header anybody with a real account name sees.
Section (b) asserts the element has actually reached its cap before it measures
anything, alongside the `.whoami`/`Clear finished` check.

| harness | what it holds down |
|---|---|
| `desk-chrome.mts` | Runs against a daemon **with a password**, and injects a finished session into the session poll — both deliberate: the account name / `Sign out` pair and `Clear finished` are two of the five things that resize `.controls`, and without them section (b) measures the narrowest that cluster ever gets, which is the one posture where the overlap it checks for cannot happen. The header carries one spawn control, and the palette does what the two removed buttons did — asserted on the request BODIES, since a workspace is two POSTs and a pinned row issuing only the first looks identical on screen. The old `⇧↵` spawns nothing rather than being repurposed onto the selected ticket. The layout switcher is centred on the HEADER and stays there when the right-hand cluster changes width. Swept at 1600/1500/1441 (centred) and 1440/1240/1100/960 (packed — below the breakpoint the header stops centring rather than painting one control over another), against the FULLEST `.controls` this desk can carry: an account name at its cap, `Clear finished`, the folder chip. Plus a latch on the slack that breakpoint spends — the chip is the only child that can give, so a chip squeezed to its floor means the next control added to that cluster overlaps, which no `switcherRight <= controlsLeft` test can see. The four filter selects are `key=value` pills that cost the tracker no request, complete from the loaded set, and — typed free-hand — say when they name something this pull cannot contain. A closed ticket is found through `/api/tracker/search`, in a block of its own, debounced. And **(f)** the same path failing: a retry that succeeds shows the rows it fetched rather than the error it replaced, and a hung request gives up instead of wedging every later search for the life of the page. |

Spawns are **intercepted** (`page.route` on `POST /api/sessions`, answered with
a session-shaped 201). Letting them through would start a real `claude` per
check on whatever host this runs on, and the claim is what the palette ASKS the
daemon for.

To see it discriminate, restore the shell half — the daemon is untouched by this
ticket except for being asked a question it could already answer:

```sh
git show main:shell/src/App.vue > shell/src/App.vue
git show main:shell/src/components/QuickLaunch.vue > shell/src/components/QuickLaunch.vue
git show main:shell/src/components/TrackerSidebar.vue > shell/src/components/TrackerSidebar.vue
git show main:shell/src/lib/tracker.ts > shell/src/lib/tracker.ts
```

`tracker.ts` is in that list because the deadline on `searchTickets` lives there,
and it is one of the two things section (f) is for.

Expect **44 failures of 72**. Restore with `git checkout -- shell/` — the
redirects above write the worktree without staging, unlike
`git checkout <ref> -- path`, which stages the revert.

**Twenty-eight checks pass either way, and they are two different kinds — don't read
the second as slack.** Some are guards on things that must NOT change: the
switcher not overlapping the controls (true of the old layout too, which drifted
without colliding), bare text still filtering the loaded list, the scope chips
and the backlog switch surviving the redesign, and `no pill, and no keystroke,
re-pulled the list`. The rest guard a REVIEW FINDING in a feature `main` doesn't
have at all — `and the error note is gone with it`, `and the sidebar does NOT
claim the tracker has nothing for it` — so they cannot discriminate against the
pre-ticket tree and were each confirmed against the specific bug instead, by
reinstating it. That is the only honest way to check a fix to a fix.

**Six checks were vacuous when first written and had to be tightened**, which is
the failure mode this whole directory is about: "no pills afterwards" is
satisfied by a bar that never had one, "not merged into the repo groups" by
nothing having been found at all, "not seven queries" by a shell that never
searches, and the wedge probe by anything that rescues the hung request. The
pinned-row selection check is the sharpest example — see below.

Two of the twenty-two are the *other* direction of that rule and were added in the
same round it was fixed: a ticket-shaped query must still select a ticket, and a
generic word must claim no pinned row. Neither can fail against `main` (which
has no pinned rows to claim), but the second is a real latch — `agent` was on
two of the three rows, so `Ctrl K`, `agent`, `↵` spawned a bare claude in a repo
where every ticket is about agents. Re-adding any of `agent`, `drawer`, `split`
or `terminal` fails it.

**The palette's fixture cannot collide by accident, and that hid a real bug for
two rounds.** None of the five stub titles contains `shell`, `claude`,
`workspace` or `wo`, so a check typing a pinned row's name sees no ticket
matching the same query — and the selection rule reads BOTH. The original check
then also *clicked* the row rather than pressing `↵`, which is the one gesture
the `⇧↵` removal was justified by. `de` is the only string in this fixture
inside both a pinned row's terms ("claude") and a loaded ticket's title (DRY-5,
"…when hidden"), which is why that check uses a two-letter query that looks
arbitrary. Same shape as DRY-83's "keep epic rows on screen or it proves
nothing": the row you are NOT asserting on has to be there.

**Section (f) was added after review**, which found two bugs by reading a path
that 35 green checks had never once executed — a retry that could never visibly
succeed, and a hung request wedging the search path permanently. Both first cuts
of the new round passed against the bug they were for, and both fixes are worth
knowing:

- **Do not `__heal` before probing the wedge.** Healing releases the held
  response, so the hung promise settles and unlatches the handle on its own.
  `__break?mode=502` instead — the old request stays held, a new one fails fast,
  so "the note changed" can only mean a request went out.
- **Keep the wedge probe's own window short** (`WEDGE_PROBE_MS`). Under the fix
  the next search lands in about a second; the only thing a longer window buys
  is time for something else to rescue the hung request.

Run `epic-children.mts`, `sidebar.mts` and `backlog-toggle.mts` beside this one.
All three drive `.sidebar .searchbox input` or the scope row, which is what this
ticket rebuilt around them.

## The tombstone's resume button (DRY-62)

Needs a **database tier** — tombstones are drawn from session history, and only
Postgres retains it. Throwaway container, throwaway everything:

```sh
bunx playwright install chromium             # once per machine; see "Running these"

docker run -d --name dry62-db -e POSTGRES_PASSWORD=dry62pw -e POSTGRES_USER=drydock \
  -e POSTGRES_DB=drydock -p 127.0.0.1:55462:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine

(cd daemon && CLAUDE_CONFIG_DIR=/tmp/dry62-claude DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5392 DRYDOCK_PORT=4392 \
   DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/d62 DRYDOCK_TRACKER=fixture \
   DRYDOCK_DATABASE_URL='postgres://drydock:dry62pw@127.0.0.1:55462/drydock' \
   node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4392 bunx vite --port 5392 --strictPort &)

(cd daemon && CLAUDE_CONFIG_DIR=/tmp/dry62-claude node --import tsx ../scripts/verify/tombstone.mts)
```

`CLAUDE_CONFIG_DIR` must be the same value in both places: the harness plants
and deletes a transcript under it, and the daemon resolves transcripts from its
own environment. Point it at a scratch directory rather than `~/.claude`, or
the harness will `chmod 000` your real one for six seconds.

| harness | what it holds down |
|---|---|
| `tombstone.mts` | A tombstone's button tells the truth about the conversation behind it. The gate was `command === "claude" && agentSessionId`, and an id is not a transcript: the SessionStart hook reports one whether or not the CLI is persisting anything, so every session a pre-DRY-59 daemon spawned recorded an id pointing at nothing. Asserts the label BOTH ways, that the click's args agree with the label, and that a daemon which cannot read the transcript directory says nothing rather than stripping Resume from every card on the desk. |

Why a browser and not curl: `/api/sessions/history` shows the flag either way.
The claim is which word the button shows and which args the click sends — and
those are computed in two different files (`SessionTombstone.vue` and
`App.vue`), which is why they now call one shared predicate and why the harness
checks the label and the spawn separately rather than trusting either.

No SQL for the agent id and no API tokens, both on purpose: the agent session id
is planted through the daemon's own SessionStart hook exactly as an agent reports
it, and the `claude` it spawns is never prompted. There is one `UPDATE` since
DRY-101, and it is about how the session ENDED, not what it carried: a kill is now
recorded as somebody asking, and a window for such a session is dropped instead of
drawn as a card, so `/kill` alone no longer leaves anything to draw one from. The
harness puts the row into "died on its own and was forgotten" through
`docker exec $DRY62_DB psql` (default `dry62-db`, the container above). Note the plant must come AFTER the
spawn's own hook — `agent_session_id` is written `where agent_session_id is
null`, so the first writer wins.

## Clearing finished sessions (DRY-60)

Runs against **either tier**, and should be run against both — the file store is
where a swept session's scrollback was the only copy there ever was. It reads
the tier from `/healthz` and flips the notice assertion accordingly.

```sh
bunx playwright install chromium             # once per machine; see "Running these"

(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5360 DRYDOCK_PORT=4360 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/d60 \
   DRYDOCK_STATE_FILE=/tmp/dry60-state.json DRYDOCK_RUNS_ROOT=/tmp/dry60-runs \
   DRYDOCK_TRACKER=fixture DRYDOCK_CLEAR_FINISHED_AFTER_MS=8000 \
   node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4360 bunx vite --port 5360 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/sweep.mts)

# then again on the database tier — same shell, same harness
docker run -d --name dry60-db -e POSTGRES_PASSWORD=dry60pw -e POSTGRES_USER=drydock \
  -e POSTGRES_DB=drydock -p 127.0.0.1:55460:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine
# (restart the daemon on :4360 with DRYDOCK_DATABASE_URL instead of the state file)
```

**`DRYDOCK_CLEAR_FINISHED_AFTER_MS` is not optional here.** The default is five
minutes, which is right for a desk and useless for a test; the harness refuses
to run (exit 2) against anything over 30s rather than quietly waiting out the
real delay and calling it a pass.

| harness | what it holds down |
|---|---|
| `sweep.mts` | Finished sessions clear themselves and **nothing else does**. Four rounds: **A** the rail (a run that ended while you were in another tab is still there when you come back, never having counted down to nobody; the finished card announces itself before it goes; the failed one never does either; plus the tier's own line — raised on the file store once the sweep has actually cost something, absent before that and absent entirely on Postgres). **B** the desk (an unfocused finished window clears, the focused one doesn't, a running session and a workspace whose zsh is still alive are both left, `Clear finished` counts only what it would take and takes nothing that was running). **C** a crowded rail — ten runs, every countdown still rendered, still fitting its card, and still costing that card no width (the lane is one non-wrapping scrolling row, so a wider card is one pushed off the end). **D** the dock and synthetic focus: a docked window is never swept, and two windows nobody has clicked both clear. |

Why a browser and not curl: at the API all four of round B's sessions look
identical — `status: "exited"`. Which one gets swept turns on what is on the
desk, which window has focus, and whether the tab is in front of anybody, and
none of those exist outside a page. The visibility half is faked by overriding
`document.visibilityState` and firing the event rather than actually
backgrounding the tab, which would also throttle the 3s poll to once a minute
and test Chromium instead of the rule.

**Rounds C and D exist because the first cut of this harness passed against two
real bugs.** It read the countdown with `textContent`, which is returned for a
`display:none` node, and it never put more than two cards on the rail — so it
never met the density rule that hid `.meta` from four cards up, i.e. the
countdown was absent in exactly the crowded case the feature is for. So: assert
`getComputedStyle().display` and the element's GEOMETRY, and put ten cards up
rather than two. Round D is the same lesson on the desk — `wm.focusedId` is
assigned synthetically in three places, so a harness that always clicks a window
before asserting can't tell the focus exemption from "whatever the window
manager last touched is immortal".

**And round C grew a WIDTH check because the second cut passed too.** Geometry
was measured against the card, and the question is the lane: `.underway` is a
non-wrapping `overflow-x: auto` row, `getClientRects()` is non-empty for an
element an ancestor clips, so a card entirely off the right-hand edge satisfied
both "is it displayed" and "does it fit its card". The fix that prompted this
widened a counting-down card from tile (112px) to compact (176px) to make room
for the clock — measured at a 1500px viewport, that took ten cards from 1383px
of lane to 2023px against 1208px available, so it went from two cards off the
edge to five, and the sort puts the quiet counting-down ones last. Rendered and
off-screen is not better than hidden. The countdown now takes the card's second
row (the action line's, which crowding has already emptied), so it costs no
width at all — which is what the check asserts, since "all ten are visible" is
not true at any density and never was.

Two sessions per shape, deliberately: `sleep 1` ends cleanly, `exit 3` ends with
a `failure` set, `while :; do sleep 1; done` never ends. No `claude`, no tokens,
no tracker — the sweep cannot tell what was running inside a PTY and shouldn't
be tested as though it could.

## Who may use the daemon (DRY-27)

Three postures are three code paths, not three settings, so the rig runs all of
them at once — one daemon each, one vite each (`VITE_DAEMON_URL` is baked in at
vite start, so a daemon needs its own server). The multi-user one needs a
database, because that is the whole point: no Postgres, no accounts.

```sh
bunx playwright install chromium             # once per machine; see "Running these"

# The harness reads these two and has NO defaults, so the password a daemon is
# started with and the one the browser types cannot drift apart. Both 8+ chars —
# the daemon refuses a shorter one, including its own configured credential.
export DRYDOCK_TEST_PASSWORD=whatever-you-like-8-plus
export DRYDOCK_TEST_PASSWORD_B=something-else-8-plus

# A throwaway password for a throwaway container, generated rather than written
# down — a literal one in a checked-in file is a credential-shaped string that
# every scanner has to be told to ignore, forever, for no benefit.
export PGPASS=$(openssl rand -hex 12)
docker run -d --name dry27-db -e POSTGRES_PASSWORD="$PGPASS" -e POSTGRES_USER=drydock \
  -e POSTGRES_DB=drydock -p 127.0.0.1:55441:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine

# off — what a fresh clone runs
(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5392 DRYDOCK_PORT=4392 DRYDOCK_HOST=127.0.0.1 DRYDOCK_TRACKER=fixture \
   DRYDOCK_STATE_FILE=/tmp/dry27-off.json DRYDOCK_SESSIONS_DIR=/tmp/dry27s-off \
   node --import tsx src/index.ts &)
# single — one account, no database
(cd daemon && DRYDOCK_PORT=4394 DRYDOCK_HOST=127.0.0.1 DRYDOCK_TRACKER=fixture \
   DRYDOCK_STATE_FILE=/tmp/dry27-single.json DRYDOCK_SESSIONS_DIR=/tmp/dry27s-single \
   DRYDOCK_AUTH_PASSWORD="$DRYDOCK_TEST_PASSWORD" node --import tsx src/index.ts &)
# multi — accounts in Postgres
(cd daemon && DRYDOCK_PORT=4393 DRYDOCK_HOST=127.0.0.1 DRYDOCK_TRACKER=fixture \
   DRYDOCK_SESSIONS_DIR=/tmp/dry27s-multi DRYDOCK_MULTI_USER=1 \
   DRYDOCK_DATABASE_URL="postgres://drydock:$PGPASS@127.0.0.1:55441/drydock" \
   DRYDOCK_AUTH_USER=magos DRYDOCK_AUTH_PASSWORD="$DRYDOCK_TEST_PASSWORD" \
   node --import tsx src/index.ts &)

(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4392 bunx vite --port 5392 --strictPort &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4394 bunx vite --port 5394 --strictPort &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4393 bunx vite --port 5393 --strictPort &)

# the second account the isolation scenario signs in as
TOK=$(curl -s -X POST localhost:4393/api/auth/login -H 'Content-Type: application/json' \
        -d "{\"name\":\"magos\",\"password\":\"$DRYDOCK_TEST_PASSWORD\"}" | jq -r .token)
curl -s -X POST -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
     localhost:4393/api/users \
     -d "{\"name\":\"colleague\",\"password\":\"$DRYDOCK_TEST_PASSWORD_B\"}"

(cd daemon && node --import tsx ../scripts/verify/auth.mts)
```

| harness | what it holds down |
|---|---|
| `auth.mts` | The desk is behind the door: with a password set the shell renders a login view and NOT the desk, a wrong password says so, a right one opens it, a reload keeps it, a dead token returns to the door with an explanation, and signing out stops the polls. Plus the two transports that cannot carry a header (SSE and the terminal WebSocket, both on short-lived stream tokens), and multi-user isolation at the surface — B cannot see A's private run, sees A's shared one, is offered no way to clear it, and gets a read-only pane. |

Why a browser and not curl: `curl /api/sessions` returning 401 is *also* what a
shell that ignored auth entirely would be talking to. That shell would render
its desk, poll every three seconds, and put a banner about an unreachable daemon
on screen — the desk drawing anyway is the bug, and only a rendered page can see
it. The stream-token transports are worse than that: neither `EventSource` nor
the browser `WebSocket` constructor exists outside a browser, so there is no
curl equivalent of the path the shell actually takes.

**Confirm it still discriminates** before trusting a green run. Break exactly the
gate and re-run — the two checks in (b) must fail:

```sh
sed -i 's/v-else-if="!signedIn"/v-else-if="false"/' shell/src/App.vue
sed -i 's/if (signedIn.value) await startDesk();/await startDesk();/' shell/src/App.vue
(cd daemon && node --import tsx ../scripts/verify/auth.mts)   # expect: FAIL the login view replaces the desk
git checkout shell/src/App.vue
```

The one scenario that needs care when editing: **B's window count is a delta, not
an absolute**. By the time the desks are compared, B is watching A's shared run —
a window B opened on purpose — so `=== 0` would fail against correct behaviour,
and (worse) written before the watch step existed it would have passed
vacuously.

Teardown needs TWO filters, and the executable is only the first of them. This
block used to be exe-only (found by the DRY-63 review), and exe-only is not a
narrowing at all for the supervisors: `pgrep -f "supervisor/main"` matches every
supervisor on the machine and they are all the same `node` binary, so it
`kill -9`s the dev daemon's live agents and prod's (`:4318`) along with these
three. The verify skill (`.claude/skills/verify/SKILL.md`) names this exact failure — an exe-only
loop "kills live agents belonging to daemons you are not testing, including the one
holding your terminal".

So: the exe test excludes the shell running the loop (whose command line
contains both literals), and the throwaway `DRYDOCK_SESSIONS_DIR` — unique to
these three daemons and present in every one of their supervisors' argv — is
what excludes everybody else's agents. Supervisors FIRST, then the daemons, then
the directories.

```sh
# supervisors: exe AND this rig's own sessions dir
for p in $(pgrep -f "supervisor/main"); do
  case "$(readlink /proc/$p/exe)" in *node*)
    tr '\0' ' ' < /proc/$p/cmdline | grep -q "/tmp/dry27s-" && kill -9 "$p";;
  esac
done
# daemons: exe AND cwd, since other worktrees run their own
for p in $(pgrep -f "src/index.ts"); do
  case "$(readlink /proc/$p/exe)" in *node*)
    case "$(readlink /proc/$p/cwd)" in *<your-worktree>*) kill "$p";; esac;;
  esac
done
rm -rf /tmp/dry27s-off /tmp/dry27s-single /tmp/dry27s-multi
docker rm -fv dry27-db
```

## The permission gate's action row (DRY-78)

The gate BLOCKS — an autonomous run is parked on a `PreToolUse` hook waiting for
the answer — so a control that can't be reached is a run that can't proceed.
Needs no tracker, no database and no `claude`: the row is driven by posting a
hook payload with whatever `tool_name` you like.

```sh
bunx playwright install chromium             # once per machine; see "Running these"

(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5378 DRYDOCK_PORT=4378 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/dry78 \
   DRYDOCK_STATE_FILE=/tmp/dry78-state.json DRYDOCK_TRACKER=fixture \
   node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4378 bunx vite --port 5378 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/gate-actions.mts)
```

| harness | what it holds down |
|---|---|
| `gate-actions.mts` | Every control in the gate's action row is inside the panel on all four edges, inside the viewport, and lands its own hit test — across seven viewports, both modes (the answers and the deny row are different controls at different widths), and three arguments. Plus the two things the row's width and height cost elsewhere: the line naming the tool in full must not be cut, and the panel must not be pushed off the top of the desk. |

**Drive it with a long MCP tool name, not `Bash`.** One button's width is data —
`Always allow {{ gate.tool }}` — and an MCP name is a single unbreakable token
(`mcp__switchyard__transition_ticket_by_category`, 44 characters), so the row's
width depends on which tool the agent happened to call. Every gate you meet by
hand while testing is a short builtin, and those fit; that is how it shipped.
`Bash` is in the table as the control, not for coverage.

Three assertions per control, because each catches a different failure, and they
disagree about which viewports are interesting:

- **inside panel**, on all four edges. The horizontal pair: at 1600px the spill
  renders outside the panel but still inside the window, so this is the only one
  that sees it. The vertical pair: the panel is anchored by its BOTTOM and capped
  in height, so a cap with no `overflow` backstop doesn't clip the surplus — the
  action row renders past that edge and under the rail, unreachable again by a
  different route. The panel's own rect can't show that, because it stays the
  size of the cap while its content leaves; only the controls can.
- **inside viewport** — at 560px the panel itself was off-screen, so this is the
  only one that sees *that*.
- **hittable** — `elementFromPoint` at the rect's centre. A rect is healthy
  whether or not anything can reach it (DRY-74's lesson). Note the rail is
  `pointer-events: none` and draws a scrim over the desk's bottom 98px, so a
  hit-test failure here can be a missing `pointer-events: auto` rather than a
  layout overflow — and the offline banner shares this strip, so it can be
  something painting over the row rather than the row leaving.

**Measuring against the panel is what makes the wide viewports worth running**,
and it is the same discipline as DRY-60's lane: `getClientRects()` is non-empty
for an element an ancestor clips, and a viewport bound is no bound at all when
the container is 604px inside a 1600px window.

The `mcp+blob` row is the vertical axis, and it exists because the fix for the
horizontal one created it. Wrapping the row buys reachability with height, and
this panel spends height UPWARD into a desk that is `overflow: hidden` — so a
wrapped row plus a fully expanded argument put the panel's top 10px past the
edge, cutting the header off a decision. It clicks **Show all** deliberately:
the clamped blob is 104px and never the problem.

**The two shortest viewports are not more of the same.** Above ~500px of height
the panel fits however the row is arranged, so every assertion passes with or
without the height cap's `overflow` backstop — 430px and 380px are where that
backstop is the only thing between the action row and the rail. The
`tall-topbar` round is the other half: it grows `.topbar` by injected style, which
shortens the desk *without touching the viewport*. That is the one case
separating "reads the desk" from "reads the window", and it asserts the desk
really did shrink before trusting the round.

Confirmed to discriminate (DRY-100): in `RunRail.vue`, replace `props.deskHeight`
in `gateRoom` with a resize-tracked `window.innerHeight - 55` — the "reads the
window" mistake, exact for an ordinary topbar — and exactly **1 of 540**
assertions fails, `900x560 tall-topbar mcp+blob · panel top not clipped`, 30px
above the desk. Every ordinary viewport passes it, which is the point of the
round. It must be reactive to resize: with a bare `window.innerHeight` the
computed evaluates once at the first viewport and never again, and the run then
reports 10 failures across nine rounds that say nothing about the property.

It was a `notice-up` round until DRY-100: a tracker outage raised a notice that
sat in the flex column above the desk and pushed it down. Notices are toasts now
and take no space, so nothing the app does shortens the desk any more — which is
what that ticket was for — and the property lost its product trigger, not just
its selector. The lever is scaffolding now, and the harness says so.

The sidebar is deliberately NOT varied, though it was the reason `100vw` was the
wrong reference: `sidebarOpen` is a `ref(true)` that nothing toggles, so the app
cannot vary it either — and the fix made the panel's width relative to the rail,
which is what stopped the sidebar mattering at all.

Two of the assertions do not discriminate against `main`, and that is
information rather than a defect — `main` had a *worse* bug masking each. The
panel's `max-width` was measured against `100vw` while the panel hangs off the
rail, which starts after the 266px sidebar, so on `main` the panel was 520px
wide and simply hung off the screen: its action row never overflowed it, and its
`.ask` line had width to spare. Point the harness at the tree with only
`overflow-wrap: anywhere` removed to see the tool-name check bite (82px), and at
`main` for the other 46.

Same technique for the vertical half, which `main` also can't discriminate for
the same reason: drop `overflow: hidden auto` and the sticky positioning from
`.actions`, and the four-edge check reports the row spilling 9-85px past the
panel's bottom at the short viewports.

## The terminal's clipboard keys (DRY-71)

Self-contained: a throwaway daemon, a vite, and a browser. No tracker, no
database, no `claude` — the panes are `/bin/sh`. About 30 seconds.

```sh
npm i playwright --prefix scripts/verify     # ad-hoc; not a repo dependency

(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5379 DRYDOCK_PORT=4379 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/dry71 \
   DRYDOCK_STATE_FILE=/tmp/dry71-state.json DRYDOCK_TRACKER=fixture \
   node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4379 bunx vite --port 5379 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/clipboard.mts)
```

Panes are told apart by their working directory: a window's kind comes from its
COMMAND (and since DRY-102 is a dot's shape, not a word), so five `/bin/sh` panes
are identical in the bar, and the `~/<cwd>` chip in it is the only thing about a spawn the desk renders that the caller picks.
**The harness creates those directories itself**, deliberately — it used to ask
you to `mkdir` them, and a missing one is silent and looks exactly like a product
bug: the daemon records the cwd it was handed, so the frame still says `~/<dir>`
and the pane still attaches, while the PTY dies on the spot and every keystroke
after that vanishes into what looks like a working terminal. `attached()` now
also refuses DRY-41's exit banner for the same reason.

| harness | what it holds down |
|---|---|
| `clipboard.mts` | Copy and paste from the keyboard, in both directions and between two panes, plus the two keys that must NOT change: `Ctrl+C` still raises SIGINT and `Ctrl+V` still sends SYN. Also that the shell never reaches for `navigator.clipboard`, which is absent on the plain-HTTP origin prod is served from, and that `Ctrl+K` still opens the palette — DRY-71 moved that chord's letter-matching into a helper it now shares with the clipboard keys. |

Five things about it are deliberate.

**It presses the keys for real and asserts on the PTY's echo.** Dispatching a
`paste` ClipboardEvent from the harness proves xterm's listener works, which was
never in doubt — the bug is that the listener is *unreachable*. `page.keyboard`
goes through Chromium's input pipeline and therefore through its
editing-command table, which is the half under test, and characters appearing in
`.xterm-rows` are something only a real paste could have put there.

**The panes run `stty lnext undef`.** Without it a `^V` reaching the tty is
swallowed by the line discipline's literal-next and echoes nothing — so the SYN
this ticket is named for is invisible at the only surface the harness can see,
and the check that it is *deliberately still there* would pass against anything.

**It takes `navigator.clipboard` away from the page** (`addInitScript` stashes
the real object on `window.__clip` for the harness's own seeding and reading,
and leaves the page a throwing stub). 127.0.0.1 is a secure context, so that API
works here and does not exist in prod; without this, a fix written against it
passes every check and does nothing on the box it ships to.

**Section (f) runs the copy checks again with `navigator.platform` forced to
`Win32`.** This is the half a Linux box structurally cannot show you: xterm
mirrors a *mouse* selection into its helper textarea to feed X11's PRIMARY
selection, guarded by `Browser.isLinux`, so on Linux there is always a selection
lying about and `queryCommandEnabled("copy")` is true for reasons that have
nothing to do with the terminal. Two checks stand in front of the copy ones and
prove the override took: the mirror really is absent (`textarea.value` empty and
its selection range collapsed — the mirror IS those, so they are what gets read,
not `window.getSelection()`, whose treatment of a textarea selection is a
browser-version detail and could report "empty" for the wrong reason), and the
command really does report itself disabled. If either flips, everything under
them is vacuous.

**Section (g) is the fallback, and it is a stub browser built to order.** Every
browser measured returns true from `execCommand("copy")` — Chromium and Firefox,
Linux and forced-Win32 — so nothing else in the file ever reaches
`copySelection`'s second attempt, and an untested fallback for a *silent* failure
is worse than none. So `document.execCommand` is replaced with one that refuses
exactly the first `copy` per press, returning false without copying, which is
what a disabled command does. It refuses on a counter the harness arms rather
than by inspecting the selection: on this Linux host the mirror keeps handing the
bare attempt a selection, so a selection-sniffing stub never refuses and the
section passes having tested nothing. (Written down because that is the first
version this shipped as.)

Confirm it discriminates by swapping in `main`'s copy of the two shell files —
`git show origin/main:<path> > <path>`, let vite reload, then restore from a
backup copy. **Not `git stash`**: the fix is committed on this branch, so
stashing only removes uncommitted review edits and reports 1 failure instead of
5, which reads like the harness going soft. Against `main` it fails **5 of 25** —
both `Ctrl+Shift+C` checks, the round trip between panes, and both of (g)'s.
Removing *only* the fallback (drop the `if (…) return;` in `copySelection`) fails
exactly one, (g)'s last, which is how you know that branch isn't dead code.

Note what does *not* move, because it is the ticket's premise and it was wrong:
`Ctrl+Shift+V` and `Shift+Insert` already pasted before this change, and
`Ctrl+Insert` already copied — in both platform conditions. xterm's ctrl branch
requires `!shiftKey`, so it never claimed ctrl+shift+letter and `_keyDown`
returned before `cancel()`; the proposed fix of returning `false` for those two
would have been a no-op. Copy was the only gap, and only on `Ctrl+Shift+C`, which
no browser generates a `copy` event for.

## Per-spawn env on `POST /api/sessions` (DRY-66)

A throwaway daemon and nothing else — no browser, no vite, no database, no
tracker. A few seconds.

```sh
(cd daemon && DRYDOCK_PORT=4366 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/d66 \
   DRYDOCK_STATE_FILE=/tmp/dry66-state.json DRYDOCK_TRACKER=fixture \
   DRYDOCK_WORKTREES_ROOT=/tmp/dry66-wt node --import tsx src/index.ts &)

(cd daemon && node --import tsx ../scripts/verify/spawn-env.mts)
```

`DRYDOCK_WORKTREES_ROOT` is not decoration: one refusal case spawns against a
throwaway git repo with a ticket, which is what puts the DRY-15 worktree block —
the side-effectful code upstream of the guard — in play. Point it somewhere
disposable, because that is precisely where a regression will write. Unset, it
falls back to `~/.drydock/worktrees`, which the dev and prod daemons share.
(The harness's own header block omitted this line until review; the in-file rig
is the copy anybody reading the harness will actually paste, so the two have to
agree.)

**Run it from a shell whose env still carries the prod daemon's config, and you
will test the prod daemon's config.** The `env -u` list the verify skill gives for the
second-instance pattern applies here in full: a session spawned by Drydock
inherits `DRYDOCK_AUTH_PASSWORD` and `DRYDOCK_DATABASE_URL`, and every
unauthenticated `fetch` in this harness then 401s against a daemon it thinks is
open.

What it holds down:

- **A 201 is not evidence.** The daemon answered 201 to a body carrying `env`
  for the entire time the field was being dropped — that IS the ticket. So the
  session writes its own environment to a file and the harness reads it back
  through `/api/sessions/:id/file`: the only route those bytes can have taken is
  `execve`. Assert on what arrived, never on what was accepted.
- **A refusal must start nothing.** Every refusal is checked for its 400, for
  the key being NAMED in the message, and for the session count not moving. The
  count is the one that catches a guard placed after `manager.create`, where
  every message assertion still passes over a real PTY.
- **And it must not have DONE anything either.** The worktree block runs `git`;
  a guard below it leaves a branch and a checkout for a spawn that was refused.
  Asserted with `git branch --list` against the harness's own repo.
- **The two refusals with different messages are different claims.** A denied
  key is policy ("this is how the daemon runs the session"); a DRY-59 marker is
  physics ("the supervisor deletes it, so this could only ever look like it
  worked"). One message for both sends the caller hunting for a knob that
  doesn't exist.
- **Empty is not refusal.** Omitted, `null` and `{}` all spawn, so a client that
  always sends the field doesn't have to special-case having nothing to put in it.
- **The four keys review found reachable each have a case**, because each one
  crosses the line the deny set draws by a different door: `ALL_PROXY` (the
  hooks' `curl` obeys it, so a caller answers their own gate without replacing a
  binary), `TERM` (accepted, then silently overwritten by the daemon's own
  spread — the one thing this channel may not do), `CLAUDE_CONFIG_DIR` (the
  daemon reads its own copy to find transcripts, so a per-spawn one strips
  Resume), and `HOME` (the `-l` shell's startup files, and the
  `~/.claude/settings.json` that the gate hook is installed through). The `TERM`
  case doubles as the only route-visible test of the spread-order claim.

The `NOTE` line about claude markers is **reported, not counted**, and DRY-59
trap 1 is why: from a bare terminal there is nothing to inherit, so it would
pass just as cleanly against a deleted strip. It only means something when the
daemon under test was itself started from inside a `claude` session — which, if
you are reading this from an agent, it probably was.

Discrimination (see [the section below](#making-sure-a-harness-still-discriminates)):
against `main` it fails **41 of 47**. Six survive, and all six should:

- `spawn accepted`, `the daemon's own keys are intact` and `the session key is a
  uuid` — the arrival section's checks that don't depend on the field being
  read. A 201 arrives either way, and the daemon sets its own keys either way.
  They are context for the three beside them, not the claim.
- the three empty cases (omitted / `null` / `{}`), which assert the field is
  optional — and it was optional before, by being ignored.

Both numbers were wrong on the first pass (31 of 35, "the three that survive are
the empty cases") and review caught it. Worth stating why that matters more than
a typo: CLAUDE.md makes discrimination the precondition for trusting a green run,
so a reader who runs this and sees a different total cannot tell a stale doc from
a harness that has quietly gained or lost assertions. **Re-measure both numbers
when adding a case here** — do not count them by hand, which is how they were
wrong.

## A run's output over HTTP (DRY-63)

Two throwaway daemons and nothing else — no browser, no database, no tracker.
About a minute, most of it spent printing megabytes through a PTY.

```sh
(cd daemon && env $(env | grep -o '^DRYDOCK_[A-Z_0-9]*' | sed 's/^/-u /' | tr '\n' ' ') \
   DRYDOCK_PORT=4363 DRYDOCK_HOST=127.0.0.1 DRYDOCK_TRACKER=fixture \
   DRYDOCK_SESSIONS_DIR=/tmp/d63 DRYDOCK_STATE_FILE=/tmp/dry63-state.json \
   DRYDOCK_WORKTREES_ROOT=/tmp/dry63-wt DRYDOCK_RUNS_ROOT=/tmp/dry63-runs \
   DRYDOCK_SCROLLBACK_BYTES=4194304 node --import tsx src/index.ts &)

(cd daemon && env $(env | grep -o '^DRYDOCK_[A-Z_0-9]*' | sed 's/^/-u /' | tr '\n' ' ') \
   DRYDOCK_PORT=4364 DRYDOCK_HOST=127.0.0.1 DRYDOCK_TRACKER=fixture \
   DRYDOCK_SESSIONS_DIR=/tmp/d63b DRYDOCK_STATE_FILE=/tmp/dry63b-state.json \
   DRYDOCK_WORKTREES_ROOT=/tmp/dry63-wt DRYDOCK_RUNS_ROOT=/tmp/dry63-runs \
   DRYDOCK_SCROLLBACK_BYTES=16384 node --import tsx src/index.ts &)

(cd daemon && node --import tsx ../scripts/verify/run-result.mts)
```

**Both, not one.** This block launched only `:4363` until review caught it,
while the bullets below already said the second was required — and `skip()`
does not touch the exit code, so a paste of the one-daemon version ended
`all passed (2 skipped)` having silently dropped the only sections that can see
either ring-loss defect. That is the failure mode this whole directory is
against, in the documentation rather than the code.

Three things about that rig are load-bearing rather than tidy:

- **Two daemons, with rings on opposite sides of the cap.** :4363 at 4 MiB and
  :4364 at 16 KB, on separate sessions dirs — shared, each would adopt the
  other's agents at boot (CLAUDE.md: the sessions dir is per-port on purpose).
  Section 5 SKIPS rather than passing when :4364 is absent.
- **`DRYDOCK_SCROLLBACK_BYTES=4194304`.** The route caps its response at 1 MiB
  and the ring defaults to the same 1 MiB, so at the default the ring trims the
  output *before* the route ever sees a megabyte and the truncation branch is
  unreachable. Left unset, that whole section would go green having exercised
  nothing. The harness fails rather than passes if it finds an untruncated
  response, and names this variable in the failure line.
- **`DRYDOCK_RUNS_ROOT`.** The handoff section starts two autonomous runs, and
  unset they write into `~/.drydock/runs`, which the dev and prod daemons share.
  It must also not sit *under* the session cwd the harness creates, or the
  "another session's handoff is refused" probe is answered by the ordinary
  cwd-confinement rule and proves nothing about the arm being tested. The
  harness compares the two paths itself and **skips** rather than passing.

**Run it from a shell still carrying the prod daemon's config and you will test
the prod daemon.** CLAUDE.md's `env -u` list applies here in full — hence its
appearance in the rig above rather than a note underneath it.

What it holds down:

- **A record that arrives is not a record that parses.** The result event is one
  ~420-byte JSON line going through an 80-column PTY and then through
  `stripAnsi`; every layer can hand back something that still *contains*
  `total_cost_usd` and no longer parses. So the harness prints a real captured
  event, `JSON.parse`s it out of the response, and asserts on
  `total_cost_usd === 0.089832` — a number nothing else on the host emits.
  Escape noise is printed on both sides of it, because a strip one character too
  greedy eats the leading `{`.
- **The cap keeps the TAIL.** The result event is emitted when a run *ends*, so
  head-truncation would discard exactly the payload the route exists for. The
  first surviving line is matched whole, which is the line-boundary cut.
- **And the search for that line boundary is bounded** (section 2b). Output
  that is one long line keeps its only newline at the very end, so an unbounded
  snap skips over the whole megabyte it just kept — measured at **1 byte
  returned** for a 2.6 MB run before `LINE_SNAP_BYTES`. This is the only case
  here that caught a bug rather than confirming a decision; the payload is
  multi-byte on purpose, since the fallback path has no line to cut on and only
  non-ASCII can show a cut landing mid-character.
- **`bytes` describes the payload it ships with**, not what was captured.
- **`complete` answers the question `truncated` cannot** (section 5, and the
  reason the rig needs a second daemon). `truncated` reports one thing: this
  response hit the HTTP cap. At default config the ring is the SAME 1 MiB and
  trims below it, so on a normal daemon a run that printed 8 MiB comes back
  `truncated: false` with most of itself missing — which is how the route read
  until the DRY-63 review. The small-ring daemon reproduces that in seconds:
  the harness asserts the head marker is gone *from the bytes*, that `truncated`
  is nonetheless false, and that `complete` is false. Removing the one line in
  `session.ts` that records a ring drop turns that last check red and nothing
  else, which is what makes it worth its own daemon — section 2's version of the
  claim passes on `!truncated` alone.
- **And the supervisor's ring counts too** (section 5b, the second review's
  🔴). A supervisor spawns its PTY before it binds its socket, so a command that
  prints fast has already overflowed *its* ring before any daemon can attach —
  and if nothing is printed afterwards the daemon's own trim never fires, so a
  session it spawned itself came back `complete: true` over a hole. Closed by an
  optional `dropped` on `SupervisorHello`; **no PROTOCOL_VERSION bump**, per the
  policy `wire.ts` already states for `SessionMeta.owner`.
- **`/file` serves this session's own handoff and nothing else** — three
  negative probes beside the positive one.

Discrimination (see [the section below](#making-sure-a-harness-still-discriminates)):
against `main` it fails **28 of 35**. Seven survive, and all seven should — the
unknown-id 404, the three negative handoff probes, the ordinary in-cwd read, and
the two checks on files the harness wrote itself (the decoy, and 5b's payload). They are answered by code
this ticket did not touch, so they are green either way; a harness made only of
those would look identical on a build with none of the feature in it.

Three more used to survive, and finding them is the reason to run this rather
than assume it: `no escape sequences survive`, `it stayed under the cap` and
`the head was the half dropped` were all satisfied by an **empty** response, so
a route that had stopped answering entirely still showed three green lines. They
carry `text.length` guards now. A fourth — the runsRoot decoy probe — was
passing only because a leftover file from hand-testing happened to be on disk,
and answered 404 rather than 403 the moment the rig was cleaned; the harness
writes that file itself now. **Re-measure both numbers when adding a case here.**

## Reaping finished worktrees (DRY-90)

A throwaway daemon plus the DRY-72 stub tracker — no browser, no database.
Fifteen seconds, four of which are waiting out a turned-down sweep interval.

```sh
(cd daemon && STUB_PORT=4396 node --import tsx ../scripts/verify/stub-tracker.mts &)

(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5390 DRYDOCK_PORT=4390 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/d90 \
   DRYDOCK_STATE_FILE=/tmp/dry90-state.json \
   DRYDOCK_WORKTREES_ROOT=/tmp/dry90/wt DRYDOCK_REPO_PATHS=demo=/tmp/dry90/demo \
   DRYDOCK_WORKTREE_REAP_MS=4000 \
   DRYDOCK_TRACKER=switchyard DRYDOCK_SWITCHYARD_URL=http://127.0.0.1:4396 \
   DRYDOCK_SWITCHYARD_TOKEN=stub node --import tsx src/index.ts &)

(cd daemon && node --import tsx ../scripts/verify/worktree-reap.mts)
```

The harness builds its own bare-origin-plus-clone under `/tmp/dry90`, so nothing
here touches a real repo — but `DRYDOCK_WORKTREES_ROOT` is still the line that
matters most in that block. Unset, it is `~/.drydock/worktrees`, which the dev
and prod daemons share and which is full of real work; this harness deletes
worktrees for a living. So it **asks the daemon** where its root is
(`/api/repos/resolve`) and refuses to run if that isn't the fixture's. It used
to compare its own constant against a drydock-looking string, which is the same
string whatever the daemon is doing — a guard that could not fire, over the one
mistake worth guarding.

`DRYDOCK_SESSIONS_DIR` is nested one level (`…/sessions-4390`) on purpose: the
cross-daemon case writes a sibling `sessions-4999` beside it, which is how a
daemon finds out that ANOTHER daemon has a live agent in a worktree it can see.

`DRYDOCK_WORKTREE_REAP_MS` must match the harness's `REAP_MS` (default 4000).
Six hours is the right default and a terrible test — DRY-49's timeout and
DRY-60's sweep delay again — so it refuses anything over 30s rather than pass by
never reaching a sweep.

The stub tracker supplies the half git cannot answer: `DRY-2` is in progress and
`DRY-3` is closed, which is how the SQUASH-merge case is tested — a branch whose
commits are all on the remote but which no containment check will ever call
merged.

What it holds down:

- **Every case is a PAIR.** A reaper that deletes the four stale checkouts on a
  host is easy, and it is impossible to notice — until months later — that it
  also deleted the one holding two unpushed commits. So each removable worktree
  is asserted beside one that differs in exactly one respect and must survive:
  merged-and-clean against merged-but-modified, against merged-but-untracked,
  against clean-but-two-commits-unpushed, against never-pushed-at-all. And
  against merged-with-an-IGNORED-file, which must still go — counting build
  output would make every worktree of every real project unreapable.
- **Assert on the directory, never on the response.** The route can only report
  what it believes.
- **A live session outranks the entire policy, whoever's session it is.** The
  in-use worktree is created by the daemon's own spawn path and then genuinely
  merged, so every other check in the file says remove it and the session is the
  only thing in the way. It is re-checked after the scheduled sweep, because that
  is the trigger that runs with nobody present. A second case does the same with
  a session belonging to a DIFFERENT daemon — the registry is per-process while
  `~/.drydock/worktrees` is per host, so this daemon's own registry is a truthful
  answer to the wrong question.
- **A branch that has never committed anything is not "merged".** It sits
  exactly on `origin/main`, so containment says yes; reading that as finished
  reaps a freshly spawned agent's checkout without ever asking the tracker.
  Asserted as a pair — the same shape with an open ticket must be kept and with
  a closed one must go — because either alone reads as "never reap a fresh
  worktree", which would leave exactly the litter this ticket is about. This is
  also why the merged cases here do a real `--no-ff` merge rather than a bare
  `git worktree add`.
- **The branch survives, and the worktree can be re-added.** The second half is
  the `rm -rf` trap: deleting the directory leaves admin metadata behind, the
  branch stays "checked out somewhere", and the failure only shows up the next
  time somebody spawns that ticket. Proved by re-adding it.
- **The dependency gets its own pair.** `POST /api/worktrees/remove` on a dirty
  worktree must 409 with the safety report and leave it there; the same request
  with `force: true` must still discard it. Discard (called Reset until DRY-89)
  is a human pressing a button and has to keep working — what it must not do is
  what it did until DRY-90, which is delete uncommitted work without mentioning
  it. DRY-89 added three more claims to that section: the refusal COUNTS what it
  found (`2 uncommitted changes (1 modified, 1 untracked)` — the dirty fixture
  has one of each on purpose, so a count that lumps them fails); a CLEAN
  worktree goes without a force (the inverse, since a route that refuses
  everything passes all of the above); and a locked worktree fails 500 in git's
  own sentence, not `Error: Command failed: git worktree remove <path>` with the
  reason buried under it.

Discrimination (see [the section below](#making-sure-a-harness-still-discriminates)),
and this one needs more than one mutation, because the predicate is enforced in
two places and the liveness/finished rules are a third:

- `removeWorktree` back to an unconditional `--force`: **4 of 35** fail (3 of 31
  before DRY-89 added the counts check), all in the `/api/worktrees/remove`
  section. One of them is a cascade worth knowing about: `force: true still
  discards it` reports 500, because the unforced call before it already removed
  the worktree. The reaper's own cases survive, correctly
  — `consider` refuses before the primitive is reached.
- `WorktreeReaper.consider` with its safety check deleted (and the primitive
  forced, or the belt underneath hides it): **12 of 31**, including `the sweep
  … leaves the dirty one where it is`. That one is the failure that would cost
  somebody work.
- the three pre-review reaper behaviours restored at once — registry-only
  liveness, `merged` short-circuiting the tracker, and a detached HEAD measured
  rather than refused: **6 of 31**, a pair per behaviour. Worth running as one
  mutation, since the failing names map straight onto them.
- The **12 of 31** and **6 of 31** above were taken before DRY-89 added four
  checks (35 now). None of the four touches `consider` or the liveness rules, so
  the fail counts should stand, but they were not re-taken.
- DRY-89's own: the pre-DRY-89 `worktree.ts` + `server.ts` fail **2 of 35** —
  `…and it counts what would be lost` and `…in git's own words`, one each.


### …and which gesture may trigger it

`worktree-reap-ui.mts` is the browser half, and it needs a vite server and two
more daemon settings — the rig is in its header. The claims are the ones the
daemon cannot distinguish, because the kill it receives is byte-identical
whoever sent it:

- **B**: closing a window reaps its worktree and the desk says so, naming the
  branch it kept.
- **C**: DRY-60's automatic sweep closes a window and reaps NOTHING — asserted
  against the very worktree B just proved reapable (same ticket, same branch,
  same predicate), so the only variable is who closed the window. Aim this at a
  worktree the policy would refuse anyway and it passes against the bug.
- **A**: the panel's Discard refuses a dirty worktree, says what is in it
  (counted, modified apart from untracked), and discards it on the second press
  (`Discard anyway`). A clean worktree goes on the FIRST press and never shows
  the second button. And a failure that is not a refusal — a locked worktree,
  which the safety predicate passes and git then declines — shows a red
  `.wt-discard-error` in the panel with no override button, because forcing past
  something git didn't refuse over would only fail again. That used to leave the
  panel on the reuse state with nothing said.

`DRYDOCK_WORKTREE_REAP_MS=0` in that rig is not laziness — the scheduled reaper
has to be OFF or it removes C's worktree on its own and the sweep gets the
blame. Discrimination: move the `reapClosedWorktree` call out of `closeWindow`
and into `endWindow` (the shared path — exactly the mistake the ticket warns
about) and it fails **2 of 17** (of 28 now — DRY-89 added eleven to section
A): `the worktree is STILL THERE` and `nothing claimed otherwise`. Those two
are the whole point of the file. Swallowing the non-refusal error in
`discardWorktree` again (the `else` branch) fails **1 of 28**: `a failure that
isn't a refusal is reported`. DRY-89's section A uses DRY-5 twice — the discard
keeps its BRANCH, so the locked case re-adds the worktree on it — because DRY-5
and DRY-4 are the only loose open tickets in the stub; DRY-2 is open but has no
sidebar row until the DRY-1 epic is expanded.

## A session's first output (DRY-79)

A throwaway daemon and nothing else — no browser, no database, no tracker. Under
a minute, most of it the bulk case.

```sh
(cd daemon && DRYDOCK_PORT=4379 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/d79 \
   DRYDOCK_STATE_FILE=/tmp/dry79-state.json DRYDOCK_TRACKER=fixture \
   DRYDOCK_SCROLLBACK_BYTES=1048576 node --import tsx src/index.ts &)

(cd daemon && node --import tsx ../scripts/verify/spawn-replay.mts)
```

`DRYDOCK_SCROLLBACK_BYTES` is in that line for the same reason
`DRYDOCK_WORKTREES_ROOT` is in DRY-66's: the bulk case asserts an EXACT character
count over a ~300 KB payload, so a host whose `.env` turns the ring down fails
this file for a reason that isn't the ticket. It pins the default rather than
changing it, and a short count prints a NOTE naming the variable.

The same `env -u` sweep the verify skill gives for the second-instance pattern applies
— run this from a shell inside a Drydock session and every unauthenticated
`fetch` here meets the prod daemon's auth.

What it holds down:

- **The bytes are on a WebSocket, so no curl can see them.** The replay is one
  `{"type":"replay","data":…}` frame on `/api/sessions/:id/attach`. `POST
  /api/sessions` answered 201 and `/api/sessions` listed a healthy session for
  the entire time every session's first output was being dropped — which is why
  this went unnoticed from DRY-57 to DRY-79.
- **The marker must be output that STOPS.** A command that keeps printing proves
  nothing: the socket catches it live and the check passes over a dropped
  replay. So the session prints `PRE` once, sleeps two seconds, then prints
  `POST` — and the harness asserts `PRE` is in the replay while `POST` is *not*,
  which is what makes the first assertion mean anything.
- **Once, not merely present.** The seed and the link's `pendingData` flush are
  two paths onto one buffer; DRY-57's trap 4 applies a layer down, so the count
  is asserted rather than the presence.
- **It has to be in the daemon's RING, not just handed to the pane that was
  open.** A second pane attaches and must replay the same marker — that is the
  form the loss actually took for a reattach, for a second browser and for
  DRY-49's handoff document.
- **The one-shot case is the sharpest.** `printf` and exit: everything the
  session will ever print falls inside the window, so the pane was empty and the
  run read as a command that did nothing.
- **And its exit CODE takes the same window.** The supervisor broadcast its Exit
  frame to an empty client set, so the socket the daemon then dialled closed with
  nothing left to say and the daemon synthesized `-1`: a `printf` that exited 0
  presented as a FAILED run, with DRY-49's handoff and a tracker comment behind
  it. Asserted as both the code and the consequence (`failure` unset), because
  the number on its own doesn't say what it costs.
- **The window is not "a few frames".** The bulk case prints 100k box-drawing
  characters (~300 KB) and the harness reports how much of it was already
  buffered when the pane attached. Runs here saw 110 KB, 114 KB — and, twice, the
  whole 302 KB, i.e. a session that printed 300 KB and then showed an empty pane
  forever. Five concurrent chatty spawns measured 57-193 KB each. The exact
  character count is asserted; the ~300 KB payload also crosses
  `REPLAY_CHUNK_BYTES` when the window is that large, exercising the
  concatenate-before-decode that keeps a 256 KiB cut from landing mid-character.

**What it deliberately does not check** is the half of `adopt` that must not be
copied into `spawn`: `hello.cols`/`hello.rows`. At spawn the supervisor's sizes
came from the meta the daemon just handed it, so its hello echoes the request
and copying them is a no-op — an assertion would pass against both spellings,
which is worse than none.

Discrimination (see [the section below](#making-sure-a-harness-still-discriminates)):
against `main` it fails **7 or 8 of 17**, and the variable one is honest rather
than flaky. `the bulk session finished writing` waits for an END marker: when the
unpatched daemon's window swallows the whole burst, nothing arrives at all and it
fails; when the attach lands mid-burst, END arrives live and it passes while the
count beside it reports something like `29088 of 100000`. Re-measure both numbers
when adding a case here — DRY-66's section explains why that matters more than a
typo, and the first version of this paragraph said 12 when the file emitted 11.

The nine that always survive should. Four are attach preconditions (`a later pane
attaches`, `a pane attaches to the exited session`, `the bulk pane attached`, and
`the one-shot session has exited`) — they exist so that a socket that never
opened reads as its own FAIL line instead of as the claim beneath it failing.
`the replay is a snapshot` and `nothing was decoded across a chunk boundary` are
vacuously true of an empty replay: both are shape checks on what arrived, guarded
by the count checks beside them. And `live output still arrives after it`, `and
the rest of the session with it, once` and the bulk case's byte total exercise
the live path, which was never broken — they are the context that makes the
failures beside them mean "the replay was dropped" rather than "the socket is
broken".

## A prod deploy keeps the sessions (DRY-87)

The only harness here that owns its own systemd unit, and the only one whose
subject is `deploy/`. It renders a throwaway unit from the REAL template through
the REAL renderer, runs a daemon under it, and deploys over the top of a live
session. No browser, no database, no second terminal, about thirty seconds.

```sh
(cd daemon && node --import tsx ../scripts/verify/prod-restart.mts)
```

Run it when touching `deploy/drydock-daemon.service` or `deploy/install-prod.sh`.
It needs a systemd **user** manager (`systemctl --user` must answer) and takes
`:4387` plus `/tmp/dry87*`; it cleans up its unit, its sessions dir and its
supervisors on the way out, including after a failure.

Two claims, neither of which a curl can see:

- **`KillMode=process` spares the supervisors.** Nothing in the API changes, so
  the only evidence is a pid still there afterwards and an agent that never
  noticed. Under the default `control-group` a `systemctl restart` SIGTERMs the
  whole cgroup — supervisors, `claude`, login shells, MCP servers — and
  `install-prod.sh` ends in exactly that command, so **every** deploy did it.
- **A changed `KillMode` applies to an already-RUNNING unit on `daemon-reload`.**
  The "the deploy that ships the fix is the first one to benefit" story rests on
  this entirely, and it is the kind of systemd detail that is easy to assert and
  wrong. So the file reproduces install-prod.sh's order — start under the OLD
  unit, spawn a session, render, `daemon-reload`, `restart` — rather than
  starting with the fix already in place, which would test a much weaker claim.

**Why it renders through `install-prod.sh` rather than substituting the template
itself:** the fragile values are resolved from the deploying shell's own
environment, so a copy of that logic here would verify the copy. Hence
`DRYDOCK_DEPLOY_PRINT_UNIT=1`, which is a mode of the installer — it prints the
unit this host would get and exits, touching nothing, and is worth knowing about
on its own the next time prod won't start.

### Making sure this one still discriminates

The control case at the end is the discrimination check, and it runs on every
invocation rather than being something to arrange: it installs the same unit with
the one line commented out and asserts the supervisors are **killed**. A run
where that case reports "survived" means this file has stopped testing anything.

To see the whole thing fail the way the bug did, comment out `KillMode=process`
in `deploy/drydock-daemon.service` and run it again: **8 of 40** fail, measured
rather than counted by hand. One is the renderer's own check that the line is
there at all; the other seven are the deploy section, out of its thirteen — the
reloaded KillMode, the supervisors, the re-adoption, the log line, the re-attach,
the scrollback and the driveable PTY. Everything else still passes, which is the
point: a deploy that has just destroyed every live agent leaves a daemon that is
up, healthy and answering — that is why this needed a harness and not a curl.

Two things this file does for its own safety, both worth keeping if it is
reworked. Its throwaway unit pins `DRYDOCK_DATABASE_URL`, `DRYDOCK_AUTH_PASSWORD`
`_HASH` and `DRYDOCK_MULTI_USER` **empty** — it starts its own daemon with
`WorkingDirectory=<repo>/daemon`, so `env.ts` walks up and loads the checkout's
`.env`, and on a host that has run `bun run db:up` the daemon would come up on
the Postgres tier and 401 every fetch here. That is the verify skill's `env -u` sweep in
the only form available to a unit file. And the relaunch check runs the real
installer with a scratch `HOME` and a stub `systemctl` alongside the stub
`systemd-run`: it depends on the guard `exec`ing before anything else runs, which
is the very thing under test, so a guard that stops firing has to produce a
failed check rather than a real deploy over the host's prod unit.

One check **skips** rather than fails when this is run from a plain terminal —
the relaunch guard, whose predicate is "am I inside the drydock-daemon cgroup".
There is no honest way to fake that from inside the harness, so run this file
from a Drydock session (which is where somebody deploys from, and the entire
reason the guard exists) to see it.

## The deploy's health check (DRY-81)

`install-prod.sh` ends by polling the daemon it just restarted, and that poll
was `curl -fsS .../api/sessions`. `-f` exits non-zero on 4xx, so on a host with
`DRYDOCK_AUTH_PASSWORD` set the route's **correct** 401 to an anonymous caller
read as "daemon not answering": every deploy printed an error naming
`journalctl`, and exited 1, over a daemon that was up and serving. The first
install is clean because auth isn't configured yet — the bug arrives with the
second deploy.

```sh
node --import tsx scripts/verify/deploy-probe.mts
```

No browser, no database, no systemd, no second terminal: this file starts its
own daemons in both auth postures. It takes `:4381` (`PORT=` to move it), one
ephemeral port and `/tmp/dry81*`, and cleans up after a failure too. About a
minute, most of it the probes that are supposed to wait.

**What it drives:** `DRYDOCK_DEPLOY_PROBE=1 deploy/install-prod.sh`, a mode of
the real script that resolves the port from the prod `.env`, runs the real
probe, and exits having touched nothing. Same argument as DRY-87's
`DRYDOCK_DEPLOY_PRINT_UNIT`: a harness with its own copy of the curl would be
verifying the copy. It is worth knowing about on its own — "would this host's
deploy call its daemon healthy?" is now a question you can ask without deploying.

Five claims, and the middle ones are what a naive fix gets wrong:

- **A 401 means the daemon is up.** The posture is a real daemon with a real
  password, and its anonymous status code is asserted **before** the probe runs
  against it. The control beside it runs the literal old command (`curl -fsS`)
  against the same daemon and requires it to FAIL — without that, the check
  below it could pass because auth wasn't actually on. That posture is `single`;
  the claim that `multi` answers an anonymous caller identically is reasoned in
  a comment there rather than measured, because `multi` needs Postgres and this
  file deliberately takes none. Don't read it as covering all three postures.
- **Anything else on the port does not.** "Any HTTP response means it's up"
  cures the ticket and then reports a healthy deploy while prod is down behind a
  proxy — 502/503/504 is exactly what a reverse proxy with a dead upstream
  answers. And rejecting 5xx is not enough either: a stray web server's plain
  200 page cannot be told from the daemon by status code, so the probe requires
  `"sessions"` in a 200 body and `"authRequired"` in a 401 one. Squatters
  answering 404, 503 **and 200** must all fail, naming what they saw. This is a
  deploy-path case, not a lab one — if something is already holding `:4318` the
  daemon loses the bind and exits, and the squatter is what answers.
- **The probe cannot hang the deploy, and cannot give up on it either.** It had
  no timeout at all, so a listener that accepts and never answers waited forever
  with nothing on stdout; `-m 5` bounds an attempt, and a black-hole listener
  must give up, asserted on wall-clock. The budget for the whole poll went the
  other way — it was five one-second sleeps, and prod reconciles its sessions
  before it binds (DRY-57), so a host with enough live agents gets this ticket's
  sentence again through a slow boot. Sixty seconds now, with
  `DRYDOCK_DEPLOY_PROBE_BUDGET` for this harness's seven failing cases.
- **The probed path is the deploy's path.** Static reads of the script: one
  curl, no `-f`, and the deploy tail calling `probe_daemon`. They exist to catch
  a second, differently-spelled curl being added to the tail — which is the
  shape this bug had.
- **And it reads the `.env` the way the daemon does.** That file is hand-edited
  on a prod host, so `DRYDOCK_PORT="4318"` is an ordinary thing to find in it —
  and `cut` alone probes `:"4318"` while the daemon is on 4318, which is this
  ticket again in a different spelling. Appending a second `DRYDOCK_PORT` line
  is the same trap and worse, since neither port looks wrong in the file:
  `env.ts` takes the FIRST occurrence, so `tail -1` probes a port the daemon is
  not on. There are checks for both shapes.

The failure line is asserted on too, in three arms, because it decides where
somebody looks next. Nothing listening is a `journalctl`. A **5xx** is either a
proxy with a dead upstream or the daemon's own catch-all — `server.ts` turns any
unhandled throw into a 500 — so it is a journal too. Anything else means
somebody has the port and the journal will only say the daemon could not bind.
Both halves of that shipped wrong once, in opposite directions: one hint for
every failure, then a split that asserted the daemon could never be the
answerer.

### Making sure this one still discriminates

Thirteen mutations, all measured, each failing a different section:

| mutation | fails |
|---|---|
| accept only `200` (the ticket's bug) | **3 of 35**, all in "auth on" |
| accept any HTTP response (the overcorrection) | **8 of 35**, every squatter check |
| accept on the status code alone, body unread | **2 of 35**, the 200 squatter |
| drop `-m 5` from the curl (unbounded) | **2 of 35**, the black-hole pair |
| put `-f` back on the curl (either line) | **4 of 35**, "auth on" plus the static check |
| `prod_port` without its quote/space trim | **2 of 35**, the quoted and spaced `.env` |
| `prod_port` back to `tail -1` | **1 of 35**, the duplicate-key `.env` |
| `prod_port` back to a bare `^KEY=` anchor | **2 of 35**, the indented and spaced `.env` |
| drop `probe_failure`'s 5xx arm | **2 of 35**, the 503 and 500 squatters |
| a journal hint on every arm | **2 of 35**, the 404 and 200 squatters |
| the probe budget back to five seconds | **1 of 35**, the static budget check |
| the deploy tail with its own inline port lookup | **2 of 35**, two static checks |
| `prod_port` reading only `$PROD_DIR/.env` | **1 of 35**, the `daemon/.env` case |

The last two rows exist because everything else here drives
`DRYDOCK_DEPLOY_PROBE`, which calls `prod_port`, `probe_daemon` and
`probe_failure` directly — so a deploy tail that grew its own inline `grep …
| tail -1` would leave every behavioural check green. The static block binds all
three, and asserts the default budget rather than waiting it out, since the
failing probes here run at a turned-down one.

The journal pair is a **pair with disjoint failures** — the 5xx squatters assert
the hint is present, the 404 and 200 ones assert it is absent — so each mutation
leaves the other's checks green. Review caught this table naming the wrong pair,
which is worse than a missing row: the table is what the next person runs to
decide whether this file still works, and two unexpected failures read as the
mutation having hit something else.

The `^KEY=` row is the one to read if you are reworking the `.env` checks. It
failed **0 of 30** when those checks only asserted `exit 0`: `prod_port` falls
back to 4318, which on a developer's machine is the REAL prod daemon answering
401, so the probe exited 0 with a healthy verdict about somebody else's daemon —
against the exact bug the check was written for. They assert the reported port
now.

The `-f` row is worth its own note, because it changed hands during review.
While the probe read only the status code, `-f` was harmless — `-w
'%{http_code}'` still prints 401 and the flag only sets exit 22, which the
`|| true` swallows — so the static check on it was about idiom. Now that a 401
has to carry `"authRequired"`, `-f` discards the body on a 4xx and brings DRY-81
back in full. Run it with the flag on the curl's **second** line too: the static
check folds line continuations before matching, and did not before review.

Two notes for anyone reworking it. Its servers live in this process, so the
probe runs with `spawn` and not `spawnSync` — `spawnSync` blocks the event loop,
and under it every squatter accepted curl's connection into the kernel backlog
and answered nothing, so all four squatter checks passed while testing the
black-hole path a second time. And the free port for the "it reads the `.env`"
case is asked of the kernel rather than computed as `PORT + 1`: this host runs
several agents at once, each with a throwaway daemon in the 43xx range, and that
check first went green against somebody else's.

## The agent's pre-filled prompt (DRY-88, DRY-94)

A browser, a throwaway daemon, and a stub CLI on its PATH — about a minute.
Run it when touching `scheduleInitialInput` / `flushInitialInput` /
`paintsSomething` in `daemon/src/session.ts`, `spawnWorkspace` in `App.vue`, or
anything that decides when a spawned CLI is ready to be typed at.

The stub is the whole rig. `resolveSpawn` runs a bare `claude`, so a shim by
that name earlier on the daemon's PATH is how a test CLI gets in — and it has to
exist BEFORE the daemon starts, which is why it is a line here rather than
something the harness writes for itself:

```sh
bunx playwright install chromium             # once per machine; see "Running these"

mkdir -p /tmp/dry88-bin
printf '#!/bin/sh\nexec node --import %s/node_modules/tsx/dist/loader.mjs %s/scripts/verify/stub-cli.mts "$@"\n' \
  "$PWD" "$PWD" > /tmp/dry88-bin/claude && chmod +x /tmp/dry88-bin/claude

mkdir -p /tmp/dry88-repos/switchyard        # a NON-git dir, so the panel offers no worktree

(cd daemon && PATH="/tmp/dry88-bin:$PATH" \
   DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5388 DRYDOCK_PORT=4388 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/d88 \
   DRYDOCK_STATE_FILE=/tmp/dry88-state.json DRYDOCK_TRACKER=fixture \
   DRYDOCK_REPO_PATHS=switchyard=/tmp/dry88-repos/switchyard \
   DRYDOCK_WORKTREE_REAP_MS=0 \
   DRYDOCK_AGENT_PROMPT='Work ticket {key}. See {repo} through.\nLeave {{esc}} alone.\nAnd this line too.' \
   node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4388 bunx vite --port 5388 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/prefill.mts)
```

The absolute loader path in the shim is not decoration: the daemon spawns that
CLI with the SESSION's cwd, so a bare `--import tsx` resolves from a directory
with no `node_modules` and the "agent" dies with `ERR_MODULE_NOT_FOUND` — which
presents as a pane that draws nothing and a prompt that went nowhere, i.e. as
this ticket's bug.

Two of those lines arrived with DRY-94 and are not optional either:

- `DRYDOCK_AGENT_PROMPT` must be **exactly** that string, `\n` and all — note
  the single quotes, which are what keep the shell from eating the backslash.
  Rounds 5 and 6 are about which prompt reaches the CLI, and the harness reads
  `/api/config` before round 1 and REFUSES (exit 2) if the daemon serves
  something that is neither that string nor its decoded form — asserting the
  built-in default against a rig that never set the variable would be a pass
  bought by not testing. Every piece of the template carries a check: both
  placeholders expanding, the doubled-brace escape coming out as a literal
  `{esc}`, and BOTH `\n`s arriving as real newlines whose three lines reach the
  CLI as one block (which is the bracketed-paste path). Two rather than one
  because a single escape is a template where `replace` and `replaceAll` cannot
  be told apart, and the harness has to decode the way the daemon does.
- `DRYDOCK_WORKTREE_REAP_MS=0` because a throwaway daemon otherwise runs DRY-90's
  boot sweep over the worktrees of whoever is running the harness. It only ever
  removes work that is clean and merged, so nothing is lost — but a test daemon
  that deletes anything on the way up is not a thing to leave switched on.

What it holds down:

- **A prompt that was SENT is not a prompt that ARRIVED**, and only the CLI can
  tell the difference. The route answered 201 and the pane's `{type:"input"}`
  frame went out on the socket for the whole time this was broken. So every
  assertion is on bytes `stub-cli` echoed back, and the stub reports early input
  as `[dropped N chars typed before I was listening]` rather than leaving the
  harness to infer a loss from an absence.
- **`cat` would pass against the bug**, which is why the stub exists: it reads
  from its first instant, so a prompt typed at 700ms lands in it. The stub
  models the measured v2.1.238 startup — escape-only writes, a banner at 1200ms,
  input accepted at 1400ms — and drops what comes before that.
- **The stub goes raw at t=0** for the same class of reason. Left in canonical
  mode, the tty echoes what is typed at it, so a prompt that reached a CLI which
  was not listening still appeared in the pane's rows: `the prompt is in the
  composer` passed against the bug until this was fixed.
- **Once, not merely present.** The old design could type the seed again from a
  re-mounted pane, so the count is asserted.
- **The browser never types it.** The structural half — with the prompt on the
  daemon there is no copy for a poll, a re-mount or `forgetWindow` to lose. Note
  the check filters out escape-only payloads first: xterm answers the CLI's DA1
  and focus queries through the same frame type, so a bare "no input frames"
  test is never true and would pass against anything.
- **Pre-fill and submit are checked as a PAIR** (round 4, no browser). Checking
  only that a supervised spawn doesn't submit is passed by deleting the submit
  outright — at which point every autonomous run sits at a full composer nobody
  ever sends.
- **WHICH prompt arrives, not just that one did** (rounds 5-6, DRY-94). Round 5
  is the whole chain unstubbed: the env var above, through `/api/config`, into
  the composer, typed by the daemon, echoed by the stub. Round 6 starts a SECOND
  daemon with the variable EMPTY and relays its real config body into the page
  with `page.route` — a desk's daemon URL is baked in by Vite and can't be
  re-pointed from a running browser, so the built-in default is read from a
  daemon that actually has none set rather than from a fixture. Empty rather
  than absent because `env.ts` skips keys already in the environment, which is
  what stops a `.env` above the checkout from quietly supplying one; the rest of
  `DRYDOCK_*` is stripped from that child for the reason CLAUDE.md gives.
  (Multi-line delivery is round 5's job: the shipped default is a single line
  on purpose, because a `.env` cannot carry two.)

Discrimination (see [the section below](#making-sure-a-harness-still-discriminates),
which carries the recipe). Two eras, and they are separate numbers:

- **DRY-94's half**: `perl -0pi -e 's/props\.agentPrompt \|\| LEGACY_AGENT_PROMPT/LEGACY_AGENT_PROMPT/'`
  on `shell/src/components/TicketDetail.vue` restores the pre-DRY-94 behaviour
  exactly — a hardcoded sentence, the served template ignored — and fails
  **3 of 33**: round 5's `the configured prompt arrived` and `{{esc}} survived`,
  and round 6's `the built-in default reached the CLI, whole`. Restore it with
  `cp`/`git checkout` and note that `git checkout HEAD -- <path>` will take any
  uncommitted work on that file with it. Dropping `agentPrompt` from
  `/api/config` instead makes the harness refuse (exit 2) rather than quietly
  assert the default.
- **DRY-88's half no longer completes**, and that is measured rather than
  assumed: the recipe below reverts `App.vue` to before DRY-88, but round 3 now
  drives the DRY-82 palette that checkout has never had, so the run aborts there
  on a selector timeout. It reaches 10 checks and fails 4 of them — both
  `the browser never typed it` checks, and round 1's `the prompt is in the
  composer` and `nothing was typed before the CLI was listening` — so it still
  discriminates for the rounds it gets to. The old count (**8 of 17**) was true when it was
  written and is kept here as history, not as an expectation.

**The stub is a model, and models go stale.** When Claude Code is upgraded,
re-measure rather than trusting a green run: spawn a real one with `input` set
and read `paintedAfterMs` / `waitedMs` off the daemon's `typing initial prompt`
line against the table in `docs/decisions/dry-88-initial-prompt.md`. A stub whose numbers have drifted from the
CLI's is a harness asserting against last year's terminal.

## The prompt follows the ticket's review mode (DRY-99)

`review-mode-prompt.mts`, and it needs THREE things running rather than prefill's
two: `stub-tracker.mts` (Switchyard-shaped, and it is what carries `review_mode`
on the wire), a daemon whose tracker is that stub, and a shell. Run it when
touching `toReviewMode` in `daemon/src/tracker/switchyard.ts`,
`daemon/src/agent-prompt.ts`, `pickAgentPrompt` / `defaultPrompt`, or the
`agentPrompts` block of `/api/config`.

```sh
# The same stub-CLI shim as the rig above — reuse it if it is still there.
# NB the loader path: it is under daemon/node_modules in a bun workspace install,
# not the root one the prefill rig's printf assumes.
mkdir -p /tmp/dry99-bin /tmp/dry99-repos/dry
printf '#!/bin/sh\nexec node --import %s/daemon/node_modules/tsx/dist/loader.mjs %s/scripts/verify/stub-cli.mts "$@"\n' \
  "$PWD" "$PWD" > /tmp/dry99-bin/claude && chmod +x /tmp/dry99-bin/claude

(cd daemon && STUB_PORT=4381 STUB_REVIEW_MODES=1 node --import tsx ../scripts/verify/stub-tracker.mts &)

# DRYDOCK_SESSIONS_DIR must be SHORT — a unix-socket path is capped near 100
# bytes, and a spawn from a long directory fails with a message that says so.
(cd daemon && PATH="/tmp/dry99-bin:$PATH" \
   DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5389 DRYDOCK_PORT=4389 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/d99 \
   DRYDOCK_STATE_FILE=/tmp/dry99-state.json DRYDOCK_TRACKER=switchyard \
   DRYDOCK_SWITCHYARD_URL=http://127.0.0.1:4381 DRYDOCK_SWITCHYARD_TOKEN=stub \
   DRYDOCK_TRACKER_CACHE_MS=60000 DRYDOCK_REPO_PATHS=dry=/tmp/dry99-repos/dry \
   DRYDOCK_WORKTREE_REAP_MS=0 \
   DRYDOCK_AGENT_PROMPT='Ordinary prompt for {key}.' \
   DRYDOCK_AGENT_PROMPT_EVIDENCE='Evidence prompt for {key}.' \
   node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4389 bunx vite --port 5389 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/review-mode-prompt.mts)   # 72 checks
```

Three lines of that rig are load-bearing. The harness REFUSES (exit 2) on the first
two rather than pass on a rig that cannot tell the answers apart; the third it
does not check, so a run without it fails round 2 confusingly rather than refusing:

- **The two prompt variables must differ.** A ticket from a Switchyard with no
  `review_mode` key takes `DRYDOCK_AGENT_PROMPT`; an `evidence` ticket takes the
  evidence one. With the defaults those are the same sentence, so a build that
  read an absent key as `evidence` would pass — the very distinction this ticket
  keeps (`undefined` is a tracker with no modes, `null` is one that has them and
  a ticket nobody classified).
- **`STUB_REVIEW_MODES=1`** adds DRY-21..26: each mode, `null`, the key absent, and
  a mode this build has never heard of. Off by default, because every row is a row
  other harnesses' counts include.
- **`DRYDOCK_TRACKER_CACHE_MS=60000`**, so the sidebar's row stays as it was when
  round 2 changes the ticket's mode underneath it.

Rounds 5 and 6 boot their OWN daemons (a fixture tracker, `DRYDOCK_*` stripped
first — CLAUDE.md on why), in parallel, from the tree, so they need no rig restart
after an edit under `daemon/src/`. Rounds 0-1 do: the rig daemon is not `--watch`.

**Teardown is a real step**, as it is for every rig here: the rounds spawn agents,
and a killed daemon leaves its detached supervisors behind (DRY-57). Kill those
FIRST, filtered on the sessions dir AND the exe as CLAUDE.md describes, and only
then remove `/tmp/d99`.

## A parent's approved plan counts for its breakdown's tickets (DRY-128)

`parent-plan-prompt.mts` runs the **real** `claude`, headless, so it costs tokens
and needs a signed-in CLI. No daemon, shell or browser. Run it when rewording
`PLAN_FIRST` in `daemon/src/agent-prompt.ts`.

```sh
(cd daemon && node --import tsx ../scripts/verify/parent-plan-prompt.mts)   # 12 checks
```

The CLI's only MCP server is the harness's own stand-in Switchyard, the host's
settings and hooks are left out, and it has no Bash, so nothing it does leaves a
scratch directory. Five cases: a `decision` and a `full` child of an approved
breakdown build their own part and submit no plan; a parent plan still in review,
a child the breakdown did not open, and a ticket with no parent each get a plan
and no code. It reads the call log and the files, never the agent's account.

`PROMPT_FILE=` points it at another tree's `agent-prompt.ts`. Against the text
before DRY-128 (`git show 2799059:daemon/src/agent-prompt.ts` into a scratch
file), **4 of 12** fail: both approved children plan again and build nothing. A
model is not deterministic, so use `RUNS=3` before trusting a reword, and
`ONLY=1,2` to repeat some cases.

## Is the daemon suspect? (DRY-48)

`/healthz` was `{ok:true, sessions:N}` from a handler that could not fail, so a
daemon that had taken an uncaught exception and stayed up looked exactly as
healthy as one that hadn't. It now reports a `status` over the faults this
process has taken, the session registry and its on-disk index, the log sink, the
tracker and the store; `/readyz` sits beside it as the thin signal.

```sh
(cd daemon && node --import tsx ../scripts/verify/health.mts)
```

No browser, no database, no second terminal: this file starts the eight daemons
it needs, one posture at a time — plus a ninth in the last section, which is
there to refuse to start — and a stub tracker of its own for the 500 case. It takes `:4348` (`PORT=` to move it, and it
refuses `:4317`/`:4318` outright), `/tmp/dry48`, and one more port for its own
stub tracker. About two minutes.

**The fault it injects is a real one.** `fault-inject.mts` is preloaded into the
daemon under test (`--import tsx --import …/fault-inject.mts`) and throws from a
timer callback when the process gets SIGUSR2 — writing `exception` or `rejection`
into `$DRYDOCK_FAULT_FILE` picks which. Two things that rules out, both of them
deliberate: the product does not grow a "crash yourself" endpoint on the same
unauthenticated surface prod serves, and the throw does not happen inside an HTTP
handler, where `server.ts`'s catch-all would turn it into a 500 and no
`uncaughtException` would fire at all.

What it holds down:

- **`degraded` must never read as `down`.** A broken store, an unreachable
  tracker, an unwritable log file and a fault the process survived all leave
  `ok:true` and `/readyz` at 200. That is DRY-45's trade restated: the daemon is
  holding somebody's live agents, and restarting it for being suspect costs
  exactly the thing staying up was protecting. `ok:false` has one cause, and the
  file proves it by chmodding the sessions directory to 000 and then deleting it.
- **The legacy shape survives.** `ok`, `sessions` and `store` (with DRY-56's
  capabilities) are asserted where they always were — half a dozen files in this
  directory read them, and this ticket had every opportunity to move them.
- **The tracker is observed, not probed.** `unknown` before anything asks, `ok`
  after a call succeeds, and — the one worth having — still `ok` after a 404 for
  a key that doesn't exist. A health endpoint that called a mistyped ticket key
  an outage would accuse a perfectly reachable Jira and, with nothing else
  polling, go on accusing it.
- **The three postures of `DRYDOCK_EXIT_ON_UNCAUGHT`.** The default exits, and
  the section proves that costs a reattach and nothing else: a fresh daemon comes
  up and adopts the session the crash didn't kill (DRY-57). `0` stays up. `idle`
  is a TRIPLE — still there a poll interval after the fault while a session runs;
  still there once that session has FINISHED and its card is undismissed; gone
  within three polls once the card is dismissed. The middle one is review's, and
  it is why the session is left to end on its own rather than killed: `/kill`
  leaves the registry synchronously (DRY-60 trap 8), so a check built on it never
  produces the exited-but-listed state and passes against a daemon that discards
  finished runs.
- **The tracker's own words stay off the anonymous endpoint.** A stub answering
  500 with a marker in its body: the marker must appear in the route's 502 and
  must appear nowhere in `/healthz`, which says `the tracker answered 500`
  instead. A pair, because "it isn't in the payload" passes just as well against
  a daemon that stopped recording why.
- **A 404 is only a caller's fault on a call that carried a key.** A second stub
  404s everything, which is what a base URL with a path prefix or a proxy that
  doesn't route `/v1/*` does. The list call must degrade the daemon; a
  `getTicket` against the same stub must not. Also a pair, and the reason the
  first version of this feature could report `state: "ok"` — refreshed on every
  poll — about a tracker that had never answered.
- **A probe must not repair.** The index check reads the configured path rather
  than calling `sessionsDir()`, which creates the directory. See the mutation
  table: that one is a latch, not a discriminator.

### Making sure this one still discriminates

Against `main` it fails **51 of 65**, and the fourteen survivors are worth
reading rather than glossing:

- **four are the legacy-compatibility checks** — `ok`, `sessions`, `store` and
  DRY-56's capabilities. They are supposed to pass; that is the point of them.
- **five are premises this ticket didn't change**: `=0` stays up, the default
  exits and nothing answers afterwards, a store with no read permission already
  reported `ok:false` (DRY-28), and the route's 502 already carried the
  tracker's own words (DRY-72).
- **one is rig setup** (a desk was saved, so there is a store file to break).
- **four pass vacuously**, and they are the interesting ones. `main`'s `ok` is
  always true, so "stays TRUE while degraded" cannot fail. `main` has no index
  probe, so "did not quietly recreate it" holds for want of a probe. `main` has
  no `tracker` field, so "the body appears nowhere in the payload" is true of a
  payload with nothing in it. And "exits once the desk is empty" is satisfied by
  a daemon that exited a minute earlier under a posture it read as `exit` —
  which is precisely why `idle` is checked from three sides rather than one.

| mutation | fails |
|---|---|
| `CALLER_FAULT` applied to any call, not just keyed ones | **1 of 65**, review's second finding |
| `/readyz`'s reason without its "a restart won't fix this" | **1 of 65** |
| `ok: status !== "down"` → `status === "ok"` | **3 of 65**, the degraded checks |
| `readiness()` refusing a degraded tracker | **1 of 65** |
| the uncaught handler not calling `faults.record` | **7 of 65** |
| `idle` counting only RUNNING sessions (review's first) | **1 of 65**, and it can only be 1 |
| `idle` ignoring whether anything is running | **6 of 65** |
| `idle` never arming | **3 of 65** |
| `TrackerWatch.failed` without its caller-fault arm at all | **2 of 65**, the 404s in (b) and (f3) |
| `TrackerWatch.failed` quoting the tracker verbatim | **3 of 65**, (f) and the (f2) pair |
| `TrackerWatch.failed` never reporting the status | **1 of 65**, the other half of that pair |
| `indexHealth` calling `sessionsDir()` | **0 of 65** — vacuous, and why is in [dry-48-health](../../docs/decisions/dry-48-health.md) |

Every row measured against the finished tree at 65 checks — including the four
that were re-run rather than carried over when section (f3) was added, one of
which moved (`no caller-fault arm at all` was 1 of 63 and is 2 of 65). A count
carried across a change to the harness is a count nobody took.


Three notes on that table. The three `idle` rows are one property seen from
three sides, and the middle one — review's — **can only ever fail one check**:
once the daemon has exited early, everything after it in the section passes,
which is exactly why the check that catches it is placed where the finished card
still exists.

The three `TrackerWatch` rows are disjoint, and the last two exist because the
first attempt at that mutation was wrong in a way worth recording. Neutering only
the ternary's HTTP arm leaves the else-branch — which is itself part of the fix —
so it measured 1, not 3, and would have gone into this table as evidence for a
property it never tested. The mutation that tests "does it quote the tracker" is
`this.lastError = oneLine(err)`, replacing the whole expression; the 1-failure
one is a different (also real) property, that the STATUS is reported at all.

And the zero is recorded rather than dropped: a harness's own vacuous check is
worth naming, because the reader who finds it needs to know it was measured.

**The rig's own trap, worth knowing before you edit this file.** Eight daemons
share one port, so a daemon that outlives its section answers for the next one —
and answers plausibly, being a real Drydock. The first run reported eighteen
failures that were all one leak. `startDaemon` refuses while anything is
listening, `stopDaemon` escalates to SIGKILL rather than giving up quietly, and
`process.on("exit")` kills the child however the file ends: a harness that
crashes halfway otherwise leaves a daemon holding the port and breaks the *next*
run instead of the one that made the mess.

## Where a spawned window lands (DRY-93)

A browser, a throwaway daemon and a stub CLI on its PATH — about three minutes.
Run it when touching `spawnFresh` / `spawnWorkspace` / `watchRun` in `App.vue`,
`setLayout` / `add` / `computeRects` in `useWindowManager.ts`, or anything else
that decides what a new window does to the desk already on screen.

The stub is the same shim DRY-88 uses and for the same reason: `spawnWorkspace`
spawns a bare `claude`, so without a shim earlier on the daemon's PATH this
starts the real CLI, once per round, on whatever host it runs on.

```sh
bunx playwright install chromium             # once per machine; see "Running these"

mkdir -p /tmp/dry93-bin
printf '#!/bin/sh\nexec node --import %s/node_modules/tsx/dist/loader.mjs %s/scripts/verify/stub-cli.mts "$@"\n' \
  "$PWD" "$PWD" > /tmp/dry93-bin/claude && chmod +x /tmp/dry93-bin/claude

mkdir -p /tmp/dry93-repos/switchyard        # a NON-git dir, so the panel offers no worktree

(cd daemon && PATH="/tmp/dry93-bin:$PATH" \
   DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5393 DRYDOCK_PORT=4393 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/d93 \
   DRYDOCK_STATE_FILE=/tmp/dry93-state.json DRYDOCK_TRACKER=fixture \
   DRYDOCK_REPO_PATHS=switchyard=/tmp/dry93-repos/switchyard \
   DRYDOCK_CLEAR_FINISHED_AFTER_MS=0 \
   DRYDOCK_WORKTREES_ROOT=/tmp/dry93-wt DRYDOCK_WORKTREE_REAP_MS=0 \
   node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4393 bunx vite --port 5393 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/spawn-layout.mts)
```

`DRYDOCK_CLEAR_FINISHED_AFTER_MS=0` turns DRY-60's sweep off — five minutes is
the right default and a terrible test, and here it is worse than useless: a
window this file has counted could be taken mid-round by something that has
nothing to do with the ticket. The two worktree knobs are not this ticket's
business either, and are set for a different reason: left at their defaults a
throwaway daemon boots pointed at the HOST's worktrees root and runs DRY-90's
sweep across other agents' checkouts. It kept all nine of them, correctly —
liveness is read from every daemon's index, not this one's — but that is a
policy no rig should be leaning on.

What it holds down:

- **All three spawn paths, in all three modes.** The palette's pinned row
  (`spawnFresh`), the ticket panel's Spawn Agent (`spawnWorkspace`) and the
  rail's Watch (`watchRun`) were three separate call sites, and a fix that
  covered one looked identical from the other two.
- **"The mode didn't change" is not the claim.** Each spawn also has to leave a
  window you can SEE, in that mode's terms — so tile asserts uniform cells and
  no overlap, and focus asserts the new window is the large pane rather than a
  200px thumbnail. Checked on its own, the mode is satisfied by a spawn that
  produced nothing at all.
- **The mode is read from the DAEMON too**, not only from the header. It is
  persisted, so a desk that snapped to float wrote "float" to `/api/workspace` —
  and a spawn that changed the mode and changed it back would still be caught.
- **The `arranged` flag** (section D), which is why this isn't cosmetic:
  `setLayout` marks the desk as arranged BY A PERSON, and DRY-28's conflict rule
  reads that flag to decide whose desk survives an outage. Nothing exposes it,
  so it is asserted through the only thing it does — the store is unreachable
  from before the first read, a spawn happens, the store heals, and the daemon's
  desk must still win.
- **Section D has to run from a TILED desk, and that is its whole difficulty.**
  The forced call was `setLayout("float")`, which the guard makes a no-op in
  float — so a version of D run from the default mode passes against the bug,
  which is exactly what its first cut did. Clicking the switcher to get out of
  float would itself set the flag, so the mode arrives from the local MIRROR
  instead (`apply()` assigns `layout` directly, deliberately: putting somebody
  else's desk on screen is not this client arranging one). Hence the reused
  browser context, and hence three different answers — mirror `tile`, daemon
  `focus`, and in D′ a click on `float` — so every check has a one-word verdict.
- **D′ is the control**, and without it D passes against an `arranged` that
  nothing ever sets, including a "fix" that deleted the flag outright.

Discrimination (see [the section below](#making-sure-a-harness-still-discriminates),
which carries the recipe): against the pre-fix tree it fails **26 of 80**. The
float round is not among them, honestly — the removed call was already a no-op
there, which is the whole reason this shipped unnoticed — so those 21 checks are
a guard on what must not regress rather than evidence of the fix.

## Reloading the desk (DRY-101)

Two browsers, a throwaway daemon and a stub CLI on its PATH. About ten minutes per
tier, and it should be run on **both**: the file store keeps no history, so it has
no card to resurrect and S1–S3 cannot fail there — the harness says so, and the
sections that can (S4–S7) still run.

Two browser CONTEXTS are the two devices — separate localStorage, so neither sees
the other's mirror. "Stale" is not simulated: device B is opened first and left
alone while A closes things, which is what a laptop in a drawer is. **B has to
write for any of it to fail**, and the harness makes it with a click on a window
(`bringFront` bumps z, the deep watcher pushes the whole desk). A version that only
watched B passed against the bug.

```sh
bunx playwright install chromium             # once per machine; see "Running these"

mkdir -p /tmp/dry101-bin
printf '#!/bin/sh\nexec node --import %s/node_modules/tsx/dist/loader.mjs %s/scripts/verify/stub-cli.mts "$@"\n' \
  "$PWD" "$PWD" > /tmp/dry101-bin/claude && chmod +x /tmp/dry101-bin/claude

# database tier only — a FRESH container whenever you want a schema that has never
# seen migration 004:
docker run -d --name dry101-db -e POSTGRES_PASSWORD=dry101pw -e POSTGRES_USER=drydock \
  -e POSTGRES_DB=drydock -p 127.0.0.1:55101:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine

(cd daemon && PATH="/tmp/dry101-bin:$PATH" \
   DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5401 DRYDOCK_PORT=4401 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=/tmp/d101 \
   DRYDOCK_TRACKER=fixture DRYDOCK_CLEAR_FINISHED_AFTER_MS=0 \
   DRYDOCK_WORKTREES_ROOT=/tmp/dry101-wt DRYDOCK_WORKTREE_REAP_MS=0 \
   DRYDOCK_STATE_FILE=/tmp/dry101-state.json \
   node --import tsx src/index.ts &)
   # …database tier: replace DRYDOCK_STATE_FILE with
   #   DRYDOCK_DATABASE_URL='postgres://drydock:dry101pw@127.0.0.1:55101/drydock'
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4401 bunx vite --port 5401 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/desk-restore.mts)
(cd daemon && ONLY=S7 node --import tsx ../scripts/verify/desk-restore.mts)   # one section
```

**If you are an agent Drydock spawned, strip `DRYDOCK_*` from the daemon's
environment first** (CLAUDE.md, "second-instance pattern"). Such a session's own
environment carries prod's database URL, auth password and tracker token, and "real
env wins" hands them to the throwaway: the tell is `/healthz` answering
`store.kind: "postgres"` when you passed a state file.

`DRYDOCK_CLEAR_FINISHED_AFTER_MS=0` turns DRY-60's sweep off, and the harness
**refuses to run without it** — left on, a window it counts can be cleared mid-round
by something with nothing to do with this ticket. It also refuses `:4317` and
`:4318`: it kills every session the daemon has, to start each section from a clean
desk, and those are the two that own real agents. The worktree knobs are set for
DRY-93's reason (a default throwaway daemon reaps across the HOST's worktrees root).

| section | what it holds down |
|---|---|
| S1 | a window closed with the ✕ on A is still open on B; B finds its session gone. A's own window must go **at once** (within 1.5s, under one poll — the one check here that sees a missing client-side removal; DRY-60's harness does not, mutation-tested). B must draw no card and must not write the window back, and neither device may bring it back on reload |
| S2 | a desk that **already carries** closed windows — one stopped, one that exited on its own and was then cleared — heals on load and is rewritten without them. Ends with the control: a session that **died on its own** and was forgotten still gets its card. Every other check here passes for a fix that drops every window whose session has gone |
| S3 | a card dismissed on A goes from B **without a reload** (B has to ask again; up to the 15s history floor), is not written back, and history keeps both the failure and the dismissal |
| S4 | a workspace spawned from the palette on A, watched by a B that never heard of it: **one** window with both panes on B, **titled as the spawned one is**, in the saved desk, and after A reloads |
| S5 | a desk saved the old way — the agent as a bare terminal, the zsh as a window — is put back together in place: the window keeps its position and size, the zsh is not killed |
| S6 | count, layout mode and each window's rect survive a plain reload of a tiled desk on one device. **Passes against the bug** — a guard on what must not regress, not evidence of the fix |
| S7 | a pane restored into a window **narrower** than its PTY last drew at adds no stacked prompts or stray glyphs; a pane with an empty replay still fits its window; and the replay frame carries the PTY's size |

Two things about S7. It measures **what the restore added**, not what is on screen:
the shell's first prompt is drawn before the pane resizes the PTY from its 80×24
default and redrawn after, so some dirt is zsh's own and predates any replay. And a
right-hand segment that merely *wrapped* onto its own line after a shrink is reflow,
not dirt — a first cut counted it and scored a correct render as five artifacts. It
needs `zsh` on the host and skips itself without one. It failed intermittently
before the pane held fits off while a replay is parsed — both full runs on the
database tier, none of four run alone — so **run it in full at least once**, not
only through `ONLY=S7`.

Discrimination (recipe [below](#making-sure-a-harness-still-discriminates)): against
the pre-fix tree it fails **13 of 37** on the file tier and **26 of 46** on the
database tier; with the fix, 0 of 37 and 0 of 46. S1–S3 account for 13 of
the database tier's failures and none of the file tier's.

## The ticket panel's comment thread (DRY-76)

Two harnesses, because the claim has two halves and neither can see the other's
failure. `ticket-thread.mts` is about what the daemon HANDS OVER, on both
providers; `ticket-panel.mts` is about what the panel then SAYS about it.

```sh
(cd daemon && node --import tsx ../scripts/verify/ticket-thread.mts)
```

Self-contained: it starts a stub tracker that speaks both wire shapes on one
origin (`:4376`) and a throwaway daemon per provider (`:4377`), needs no
credentials and no network, and takes about fifteen seconds. Override
`STUB_PORT` / `DAEMON_PORT` if either is busy.

| harness | what it holds down |
|---|---|
| `ticket-thread.mts` | `?thread=true` reaches the provider, from a real daemon, on Jira and on Switchyard. The thread arrives ending at the NEWEST comment (Jira pages `comment` oldest-first, so the inline page is the wrong end of it), `commentCount` survives as the tracker's total rather than the window's length, a Switchyard tombstone is neither shown nor counted, and the epic comes back with it. Also what it COSTS — one upstream GET without the flag, three with — and that two opens in a row both reach the tracker, because this route is deliberately uncached. |

Why a real daemon rather than the providers in-process, which
`tracker-getticket.mts` already does: `createTracker` **falls back to the
fixture provider** when a live provider is selected but unconfigured, and says
so only in a log line. A harness that trusted `DRYDOCK_TRACKER=jira` would
assert against fixture data with no Jira in the picture — so every round checks
`/api/tracker/info` first and asserts only on bytes the stub could have
produced. It is also the only rig here that can catch `?thread=true` being
dropped between the browser and the provider, which is the one thing the route
change can get wrong.

The browser half needs a rig — the lightest one in this file, since nothing is
spawned:

```sh
bunx playwright install chromium             # once per machine; see "Running these"

(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5384 DRYDOCK_PORT=4384 DRYDOCK_HOST=127.0.0.1 DRYDOCK_TRACKER=fixture \
   DRYDOCK_STATE_FILE=/tmp/dry76-state.json DRYDOCK_SESSIONS_DIR=/tmp/dry76-sessions \
   node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4384 bunx vite --port 5384 --strictPort &)

(cd daemon && node --import tsx ../scripts/verify/ticket-panel.mts)
```

| harness | what it holds down |
|---|---|
| `ticket-panel.mts` | The panel renders the thread, newest first, and says how much of the record it is showing. Round 1 is the whole path unfaked (real daemon, fixture provider, real `?thread=true`) on ARGY-89 — the fixture ticket whose second comment cancels a feature its description still describes. Rounds 2-6 fulfil the route in the browser for the four shapes a fixture tracker cannot produce; round 7 holds DRY-74's line (forty comments scroll inside `.desc` instead of pushing **Spawn Agent** off the panel); round 8 switches tickets mid-flight, with the FIRST request held 3s so the reply order is guaranteed wrong rather than raced. |

Three of those rounds exist to keep three different facts from rendering as the
same sentence: "no comments", "63 comments and none of them arrived", and "the
tracker never answered that question". Rendered identically, the last two read
as the first — DRY-55's failure on a second surface, and the reason the panel
warns in amber on two of the three.

**`VITE_DAEMON_URL` is the only override that works.** `page.addInitScript`
setting `window.__DRYDOCK__` is overwritten by dev's own `public/config.js`,
which loads after it — silently pointing the page at :4317, the LIVE daemon.

Discrimination (see [the section below](#making-sure-a-harness-still-discriminates)):
against the unpatched tree `ticket-thread.mts` fails **21 of 37** — revert the
`{thread: true}` argument in `server.ts`'s ticket route — and `ticket-panel.mts`
fails **31 of 40** with the three shell files (`TicketDetail.vue`, `lib/tracker.ts`,
`style.css`) at `main`, which vite hot-reloads without restarting anything.
Both report rather than throw, so the count is readable off one run.

Round 8 has a narrower recipe worth keeping, because the race it covers is older
than the feature: drop the three `if (mine())` guards in `TicketDetail.vue`'s
ticket watcher and it fails **2 of 40** — the superseded reply repaints the
panel's description and its thread — while every other round stays green.

The handful that pass either way are negative assertions — "no cards are
invented", "no pill to jump to nothing" — and each is paired with a positive one
in the same round that does not (`the heading rendered as a heading at all`
guards the font-size comparison beside it, which reads 0 vs 0 when nothing
rendered).

## A subagent's caption (DRY-115)

`agent-caption.mts` holds down that a hook naming `Agent` or `Task` puts the
subagent's description on the rail, and that the autonomous report matcher names
both. It starts its own daemon on :4423 and bills nothing. Run it when touching
`describeToolCall` in `daemon/src/session.ts` or `REPORTED_TOOLS` in `hooks.ts`.

```sh
(cd daemon && node --import tsx ../scripts/verify/agent-caption.mts)   # 6 passed, 0 failed
```

**Make it fail:** `DAEMON_ROOT=<checkout of 1.11.0>`: **3 passed, 3 failed**.

A new name for a tool would not show up here: it was found by watching a real
run's `activity`.

## Status toasts (DRY-100)

The desk's four status surfaces — the poll's error, a failed action, a
non-failure outcome, and every notice — are an overlay rather than rows in the
flex column, so raising or clearing one moves nothing. The claim is geometric, so
`toast-stack.mts` **measures** it: `getBoundingClientRect` on `.body` and on every
`.term` (the element `TerminalPane`'s `ResizeObserver` watches) before a toast is
raised, with it up, and after it clears. That a toast rendered is never the
assertion — it was true of the in-flow version too.

Each surface is raised through the shell's own code, by failing the network calls
it makes: `GET /api/sessions` → the poll's `error`; the sidebar's Refresh against
a tracker that 502s with a paragraph → a notice; `POST …/kill` → `actionError`;
and closing a window whose worktree is reapable → `actionNote`, where the REAL
daemon reaps it and the harness only holds the request so a baseline can be taken
with the window gone and the note not yet up.

Four terminals, and a rig of its own — the same shape as DRY-90's, on different
ports so the two can run at once. Started from inside a Drydock session, strip
`DRYDOCK_*` from the daemon's environment (CLAUDE.md, "Real env wins"):

```sh
(cd daemon && STUB_PORT=4367 node --import tsx ../scripts/verify/stub-tracker.mts)

cd daemon
DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5365 DRYDOCK_PORT=4365 DRYDOCK_HOST=127.0.0.1 \
  DRYDOCK_SESSIONS_DIR=/tmp/dry100-sessions/sessions-4365 \
  DRYDOCK_STATE_FILE=/tmp/dry100-state.json \
  DRYDOCK_WORKTREES_ROOT=/tmp/dry100/wt \
  DRYDOCK_REPO_PATHS=demo=/tmp/dry100/demo,dry=/tmp/dry100/demo \
  DRYDOCK_WORKTREE_REAP_MS=0 \
  DRYDOCK_TRACKER=switchyard DRYDOCK_SWITCHYARD_URL=http://127.0.0.1:4367 \
  DRYDOCK_SWITCHYARD_TOKEN=stub node --import tsx src/index.ts

(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4365 bunx vite --port 5365 --strictPort)

(cd daemon && node --import tsx ../scripts/verify/toast-stack.mts)
```

`DRYDOCK_WORKTREE_REAP_MS=0` turns the scheduled reaper off, so the note is
provably the close gesture's and not a timer's. Afterwards: `rm -rf /tmp/dry100
/tmp/dry100-sessions`, and kill the supervisors by the loop in CLAUDE.md.

| section | holds down |
|---|---|
| 0 | a selector that can see a toast, and two terminals to measure — a measurement of zero panes passes anything |
| 1 · 2 | a CONDITION (poll error, notice): leaves by itself when its owner clears; ✕ hides it and the hide survives the owner re-reporting the same outage, then a fresh outage after a clear is a NEW toast; a notice's detail is still capped at 140 |
| 3 · 4 | an EVENT (failed action, reaper note): survives two more 3s polls (DRY-51) and leaves only on ✕ |
| 5 | an arrival does not move a toast already on screen, and the newcomer goes below |
| 6 | the same in **tile**, where an in-flow banner also *resizes* every terminal — float only moves them |
| 7 | raising a toast, and clicking its ✕, leaves `document.activeElement` on the terminal |

Roles (`alert` on errors, `status` on notes and notices) and the stack's clearance
from the rail are asserted alongside. The geometry is measured both when a toast
is raised and when it clears.

### The selectors live in one place

`toast-dom.mts` exports them, and nine harnesses import it: the eight ticketed
ones — `sidebar`, `tracker-cache`, `roam`, `surface`, `hang`, `spawn-layout` and
`worktree-reap-ui` — plus `race.mts` and `sweep.mts`, which also read `.notice`
and were missed on the first pass (a review caught them: they kept matching by
coincidence, not by contract — `ToastStack` puts `t.kind` on the element as a
class too, so the bare selector never went dark). They used to select on
`.notice`, `.error` and `p.note`, class names other components also use, and
several assert a **zero** count, which a selector matching nothing passes for
the wrong reason (trap 5). `toast-stack.mts` is what proves each constant sees a
real toast of its kind, so run it first after touching the markup.

The one harness this ticket touches that does NOT select on a toast,
`gate-actions.mts`: it raised a notice as a **lever**, to make the desk shorter
than the window, and needed a new lever rather than a new selector. See the DRY-78
section.

### Making sure this one still discriminates

The bug is "the toast is in the flow". Reproduce it with the NEW markup, so the
harness fails for the geometric reason and not because a selector vanished:

1. In `App.vue`, move `<ToastStack :toasts="toasts" @dismiss="dismissToast" />` out
   of `.body` and to just above `<!-- BODY -->`.
2. In `ToastStack.vue`, `.toasts { position: static; width: auto; }`.

Expect **11 FAILED**: 5 in the float sections (`.body` shifts down 35px for one
toast, 141px for three — the terminals move but keep their size) and 6 in the tile
section (the terminals lose 15 / 49 / 35px of height, and are still animating back
when the toast has gone, so the "…none did when it went" checks fail too). The
real tree is 0. Restore both files and confirm with a checksum before committing —
a mutation left in the tree ships.

## The mode an agent is started in (DRY-112)

`permission-mode.mts` holds down that every `claude` is started with
`--permission-mode`, `manual` as `default`: on a stand-in host whose own default
is `auto`, a `manual` run gates its first Bash or Write, supervised and
unattended; the other modes are unchanged; and a hook reporting another mode is
logged once. It starts its own daemon on :4422 and bills nothing. Run it when
touching `resolveSpawn` or `noteReportedMode` in `daemon/src/session.ts`.

```sh
(cd daemon && node --import tsx ../scripts/verify/permission-mode.mts)   # 31 passed, 0 failed
```

**Make it fail:** `DAEMON_ROOT=<checkout of 1.11.0>` (the archive-and-symlink
recipe under DRY-110 below): **11 passed, 20 failed**.

A stand-in cannot show that the real CLI takes the spelling. That was checked by
hand with `claude` 2.1.345 and 2.1.357, supervised and unattended: run one
`manual` session with an `echo` prompt on a throwaway daemon and look for
`pendingPermissions: 1`. Repeat it if the CLI renames its modes.

## A link to one session (DRY-108)

`session-link.mts` holds down `<shell>#session=<id>`: it opens the session on a
fresh browser and an open tab, through sign-in, with a waiting gate's panel open;
gone and not-yours read the same; the run-end comment carries the link; and the
saved desk is unchanged. Three daemons, three vites, about two minutes. Run it
when touching `shell/src/lib/sessionLink.ts`, the link view in `App.vue`, or
`sessionUrl` in `daemon/src/runs.ts`.

The `off` daemon needs a **turned-down sweep** (the harness refuses one over 15s),
and a Switchyard tracker pointed at the harness itself, which records the run-end
comment. From inside a Drydock session, strip the inherited `DRYDOCK_*` first (see
the `verify` skill).

```sh
export DRYDOCK_TEST_PASSWORD=$(openssl rand -hex 12)
export DRYDOCK_TEST_PASSWORD_B=$(openssl rand -hex 12)   # unset to skip multi-user
export PGPASS=$(openssl rand -hex 12)
docker run -d --name dry108-db -e POSTGRES_PASSWORD="$PGPASS" -e POSTGRES_USER=drydock \
  -e POSTGRES_DB=drydock -p 127.0.0.1:4415:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine

# Teardown needs these three (verify skill): they are in every supervisor's argv.
export VERIFY=$(mktemp -d /tmp/drydock-verify.XXXXXX)
export OFF_SESSIONS_DIR=$VERIFY/off/ SINGLE_SESSIONS_DIR=$VERIFY/single/ MULTI_SESSIONS_DIR=$VERIFY/multi/

(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5410 DRYDOCK_PORT=4410 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=$OFF_SESSIONS_DIR \
   DRYDOCK_STATE_FILE=$VERIFY/off.json DRYDOCK_RUNS_ROOT=$VERIFY/runs \
   DRYDOCK_TRACKER=switchyard DRYDOCK_SWITCHYARD_URL=http://127.0.0.1:4416 \
   DRYDOCK_SHELL_URL=http://127.0.0.1:5410/ DRYDOCK_CLEAR_FINISHED_AFTER_MS=6000 \
   node --import tsx src/index.ts &)
(cd daemon && DRYDOCK_PORT=4411 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=$SINGLE_SESSIONS_DIR \
   DRYDOCK_STATE_FILE=$VERIFY/single.json DRYDOCK_TRACKER=fixture DRYDOCK_AUTH_USER=owner \
   DRYDOCK_AUTH_PASSWORD="$DRYDOCK_TEST_PASSWORD" node --import tsx src/index.ts &)
(cd daemon && DRYDOCK_PORT=4412 DRYDOCK_HOST=127.0.0.1 DRYDOCK_SESSIONS_DIR=$MULTI_SESSIONS_DIR \
   DRYDOCK_TRACKER=fixture DRYDOCK_MULTI_USER=1 DRYDOCK_AUTH_USER=owner \
   DRYDOCK_AUTH_PASSWORD="$DRYDOCK_TEST_PASSWORD" \
   DRYDOCK_DATABASE_URL="postgres://drydock:$PGPASS@127.0.0.1:4415/drydock" \
   node --import tsx src/index.ts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4410 bunx vite --port 5410 --strictPort &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4411 bunx vite --port 5411 --strictPort &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4412 bunx vite --port 5412 --strictPort &)

node --import tsx scripts/verify/session-link.mts      # 87 checks, 0 failed
```

**Make it fail**, two ways, because the desk checks pass against a shell that
opens nothing:

```sh
# 1. No links at all: put the unpatched shell back under vite. 47 of 87 fail.
for f in shell/src/App.vue shell/src/components/{RunRail,WindowFrame}.vue; do
  git show 43832de:$f > $f
done
# 2. A link that brings the session into view the obvious way. In openSessionLink,
#    before `const winId`, add:
#      if (win) win.minimized ? restoreWindow(win.id) : focusWindow(win.id);
#      else watchRun(session.id);
#    Every "the saved desk is unchanged" line for a link that opens a view fails.
```

## Workspace store: why a proxy and not `docker stop`

`docker stop` frees the port, so every connect fails instantly with
ECONNREFUSED and every latency bug hides. A real partition is host-up,
packets-dropped: the connect ACKs and nothing comes back. Three separate bugs
were only visible under the latter — see `docs/decisions/dry-28-workspace-state.md`.

`proxy-tcp.mts` also **freezes connections it has already established** rather
than only refusing new ones. The pool keeps clients idle for 30s, so a proxy
that blocks new connects alone never partitions anything at all.

## Setup

Every block below runs from the **repo root** and returns there — the `cd`s are
in subshells on purpose, so the whole section copy-pastes in sequence.

```sh
bunx playwright install chromium             # once per machine; see "Running these"

# Throwaway daemon — file store (the default tier, the one that gets forgotten)
(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5370 DRYDOCK_PORT=4370 DRYDOCK_HOST=127.0.0.1 \
   DRYDOCK_STATE_FILE=/tmp/dry58-state.json DRYDOCK_TRACKER=fixture \
   node --import tsx src/index.ts &)

# HTTP partition proxy in front of it, and the dev shell pointed at the PROXY.
# The two ports are PASSED, not implied: proxy-http defaults to :4398 → :4399,
# which is nothing this rig runs, while every harness here defaults to
# PROXY=:4371 and DAEMON=:4370. This block used to omit them and carry a
# `# :4371 → :4370` comment describing ports the proxy was not listening on, so
# it could not work as pasted — the harnesses reported a dead proxy.
(cd daemon && PROXY_PORT=4371 TARGET_PORT=4370 \
   node --import tsx ../scripts/verify/proxy-http.mts &)
(cd shell && VITE_DAEMON_URL=http://127.0.0.1:4371 bunx vite --port 5370 --strictPort &)
```

`proxy-tcp` and `proxy-tracker` need no such override — their defaults already
match the ports their rigs use.

For the Postgres tier, add a throwaway database behind the TCP proxy and a
second daemon in front of it:

```sh
docker run -d --name dry58-pg -e POSTGRES_PASSWORD=dry58 -e POSTGRES_DB=drydock \
  -p 127.0.0.1:5455:5432 --tmpfs /var/lib/postgresql/data postgres:16
(cd daemon && node --import tsx ../scripts/verify/proxy-tcp.mts &)   # :5456 → :5455, control :5457

(cd daemon && DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5370 DRYDOCK_PORT=4372 DRYDOCK_HOST=127.0.0.1 DRYDOCK_TRACKER=fixture \
   DRYDOCK_DATABASE_URL='postgres://postgres:dry58@127.0.0.1:5456/drydock' \
   node --import tsx src/index.ts &)
```

Then point `proxy-http.mts` at it (`TARGET_PORT=4372`) and pass
`DAEMON=http://127.0.0.1:4372` to the browser harnesses. **Run them against both
tiers** — the file store is what a fresh clone runs.

## The harnesses

| | asserts |
|---|---|
| `roam.mts` | Roaming resumes with no reload, for an outage starting before *and* after the first read. Includes the conflict rule as a pair: an untouched client adopts the daemon's desk live, a client that dragged keeps its own. |
| `hang.mts` | The accept-then-silence partition. A push that never settles must still raise the notice and leave recovery alive. |
| `surface.mts` | DRY-28's surface claims (wipe localStorage → reload → desk intact; a fresh profile gets the same desk) plus how the notice presents: once, no focus steal, self-clearing, and a hidden tab still recovers. |
| `timings.mts` | Postgres only. Timings, not status codes: one request per window pays the timeout, the rest return in ms, the window widens 10 → 20 → 30 and stops, `/healthz` answers instantly while cooling and resets after a heal. |
| `drift.sh` | Postgres only. An edited applied migration 503s naming the file while the live PTY keeps running; reverting clears it; a null checksum is adopted and backfilled. |
| `epic-children.mts` | DRY-83. An epic with nothing under it in the pull expands to its open children, without widening the pull, without fanning out under a filter, and without the rows blinking out when Refresh re-pulls them. |
| `health.mts` | DRY-48. `/healthz` has an opinion: a real uncaught exception is counted and reported as `degraded` without ever reading as `down`, a broken store or tracker or log sink never un-readies the daemon, and the three postures of `DRYDOCK_EXIT_ON_UNCAUGHT` do what they say — including `idle`, which must stay up while a session runs and exit once none does. |
| `spawn-layout.mts` | DRY-93. A spawn adds a window to the desk you are on: the layout mode is untouched — on the header AND on the daemon — and the new window is visible in that mode's own terms (a cell of the grid in tile, the large pane in focus). All three spawn paths, all three modes, plus the flag DRY-28's conflict rule reads: a spawn must not count as somebody arranging this desk, and a switcher click still must. |
| `review-mode-prompt.mts` | DRY-99. A ticket spawns the prompt for ITS Switchyard `review_mode`, asserted on what arrives at the PTY: each mode, `null` (unclassified), an absent key (an older server or a tracker with no modes — a different answer from `null`), and a mode this build has never heard of (read as `null`). The panel's own fetch beats a stale sidebar row and never overwrites an edit in progress; a daemon that serves no per-mode prompts (older than DRY-99) falls back to the ordinary one; `DRYDOCK_AGENT_PROMPT` speaks for `evidence` only; a blank per-mode variable is unset; `\n` decodes; a bad placeholder in ANY per-mode template refuses to boot naming the variable. |
| `window-bar.mts` | DRY-102. A window's bar prints no kind word (`shell` / `workspace` / `claude-code`) in Float, Tile or Focus; a plain shell's status dot is a square and anything with an agent in it is a circle; the word survives as the dot's tooltip; and a docked shell with no ticket still has a labelled chip, with the square it had on the desk. |
| `desk-chrome.mts` | DRY-82. One spawn control on the header and a palette that carries what the two removed buttons did; a layout switcher centred on the window rather than on the slack its siblings leave; `key=value` filter pills that cost the tracker nothing and say when they name something this pull cannot contain; and a term the pull cannot contain found through `/api/tracker/search`, debounced. |

Each exits non-zero on failure and prints one line per check.

## Making sure a harness still discriminates

A green harness proves nothing if it would also be green against the bug. Check
it the way these were checked.

**`main` is no longer the pre-fix tree, and that silently defanged the three
recipes below** (found while re-running them for DRY-80). They were written
while their ticket was still a branch, so `main` really was the broken side;
every one of them has since merged, and `git checkout main -- <those files>` is
now a no-op that leaves the FIXED tree in place. The run that follows passes,
and reads as "still discriminates" when nothing was reverted at all — the exact
false green this section exists to prevent, one layer up.

So each recipe names the commit before **its own** merge. **They cannot share
one `PRE`**, which is the second half of the same trap: the merges are ordered
(DRY-58 → DRY-55 → DRY-83), so DRY-55's parent already contains DRY-58's fix and
reverting to it would leave `roam.mts` testing a tree that was never broken.
`git merge-base --is-ancestor 3f1e228 c760181` is what that looks like when you
check it rather than assume it.

**Confirm the revert landed before trusting the run.** `git diff --stat` against
the ref must be non-empty; a `checkout` that matched nothing is silent, and the
green that follows is just the harness passing.

```sh
# DRY-58 roaming — 3f1e228 is the merge, 4a6953b the commit before it
git checkout 3f1e228~1 -- shell/src/composables/layoutStore.ts \
  shell/src/composables/useWindowManager.ts shell/src/App.vue
(cd daemon && node --import tsx ../scripts/verify/roam.mts)        # expect 6 failures
git checkout HEAD -- shell/src/composables shell/src/App.vue

# DRY-55 the sidebar's outage copy — c760181 is the merge
git checkout c760181~1 -- shell/src/App.vue shell/src/components/TrackerSidebar.vue \
  shell/src/lib/tracker.ts
(cd daemon && node --import tsx ../scripts/verify/sidebar.mts)     # expect 19 failures, across (a), (c), (e), (f), (g)
git checkout HEAD -- shell/src/App.vue shell/src/components/TrackerSidebar.vue \
  shell/src/lib/tracker.ts

# DRY-83: revert only the SHELL half, so what's under test is the sidebar
# having no way to ask rather than the daemon having no way to answer.
# 8b79ceb is the merge.
git checkout 8b79ceb~1 -- shell/src/components/TrackerSidebar.vue shell/src/lib/tracker.ts
(cd daemon && node --import tsx ../scripts/verify/epic-children.mts)   # expect 10, incl. the row's own tooltip
git checkout HEAD -- shell/src/components/TrackerSidebar.vue shell/src/lib/tracker.ts

# DRY-88 the pre-filled prompt. Its merge has no number written down here on
# purpose — this ticket's own recipe would be the fourth to rot the way the
# three above did. Find it instead, from the file that arrived with it:
#   git log --diff-filter=A --format=%h -- scripts/verify/prefill.mts
git checkout <that commit>~1 -- daemon/src/session.ts shell/src/App.vue \
  shell/src/components/TerminalPane.vue shell/src/components/WorkspacePane.vue
(cd daemon && node --import tsx ../scripts/verify/prefill.mts)     # aborts in round 3; see below
git checkout HEAD -- daemon/src/session.ts shell/src/App.vue \
  shell/src/components/TerminalPane.vue shell/src/components/WorkspacePane.vue

# DRY-94 the prompt's CONTENT. No checkout: one mutation restores the
# pre-DRY-94 behaviour exactly (a hardcoded sentence, the served template
# ignored). NB `git checkout HEAD --` would take uncommitted work on that file
# with it, so this one is copied back.
cp shell/src/components/TicketDetail.vue /tmp/TicketDetail.bak
perl -0pi -e 's/props\.agentPrompt \|\| LEGACY_AGENT_PROMPT/LEGACY_AGENT_PROMPT/' \
  shell/src/components/TicketDetail.vue
(cd daemon && node --import tsx ../scripts/verify/prefill.mts)     # expect 3 failures of 33
cp /tmp/TicketDetail.bak shell/src/components/TicketDetail.vue

# DRY-82 the desk chrome. Its merge is deliberately not written down either —
# find it from the file that arrived with it:
#   git log --diff-filter=A --format=%h -- scripts/verify/desk-chrome.mts
git checkout <that commit>~1 -- shell/src/App.vue shell/src/lib/tracker.ts \
  shell/src/components/QuickLaunch.vue shell/src/components/TrackerSidebar.vue
(cd daemon && node --import tsx ../scripts/verify/desk-chrome.mts)  # expect 44 failures of 72
git checkout HEAD -- shell/src/App.vue shell/src/lib/tracker.ts \
  shell/src/components/QuickLaunch.vue shell/src/components/TrackerSidebar.vue

# DRY-93 where a spawned window lands. Merge not written down, for the same
# reason as the two above — find it from the file that arrived with it:
#   git log --diff-filter=A --format=%h -- scripts/verify/spawn-layout.mts
# App.vue ALONE: the other half of that commit is comment, so reverting
# useWindowManager.ts too would change nothing and imply it had.
git checkout <that commit>~1 -- shell/src/App.vue
(cd daemon && node --import tsx ../scripts/verify/spawn-layout.mts)  # expect 26 failures of 80
git checkout HEAD -- shell/src/App.vue

# DRY-99 the prompt follows the ticket's review mode. Eight single mutations, each
# copied back with `cp` (NOT `git checkout`, which leaves the revert staged) and
# each measured against the checks (68 then; DRY-128 added 4, which fail none of these). Counts are what a run observed; the shell
# ones are picked up by Vite immediately, the daemon ones need the rig daemon
# restarted (rounds 4-5 boot their own from the tree and do not).
#
# a. the shell ignores the mode — the pre-DRY-99 behaviour exactly. Only the
#    absent-key ticket still passes, which is correct: it SHOULD get the ordinary one.
perl -0pi -e 's/pickAgentPrompt\(props\.agentPrompt, props\.agentPrompts, mode\)/(props.agentPrompt ?? "")/' \
  shell/src/components/TicketDetail.vue                                  # expect 16 of 68
# b. the panel trusts the sidebar row rather than its own fresh fetch
perl -0pi -e 's/detail\.value \? detail\.value\.reviewMode : t\.reviewMode/t.reviewMode/' \
  shell/src/components/TicketDetail.vue                                  # expect 2 of 68
# c. a late-arriving mode overwrites a prompt somebody is typing
perl -0pi -e 's/    if \(prompt\.value !== filledPrompt\.value\) return;\n    prompt\.value = filledPrompt\.value = defaultPrompt\(props\.ticket\);\n  \},\n\);/    prompt.value = filledPrompt.value = defaultPrompt(props.ticket);\n  },\n);/' \
  shell/src/components/TicketDetail.vue                                  # expect 3 of 68
# d. absent reads as `null` AND an unknown mode reads as absent — both halves at once
perl -0pi -e 's/if \(raw === undefined\) return undefined;/if (raw === undefined) return null;/; s/\? raw : null;/? raw : undefined;/' \
  daemon/src/tracker/switchyard.ts                                       # expect 14 of 68 (restart the rig daemon)
# e. DRYDOCK_AGENT_PROMPT speaks for EVERY mode, not just evidence
perl -0pi -e 's/\(mode === "evidence" \? base : undefined\)/base/' \
  daemon/src/agent-prompt.ts                                             # expect 1 of 68
# f. the boot check validates only the first template
perl -0pi -e 's/of AGENT_PROMPTS\.sources\)/of AGENT_PROMPTS.sources.slice(0, 1))/' \
  daemon/src/config.ts                                                   # expect 4 of 68
# g. a daemon that serves no per-mode prompts leaves the panel with nothing —
#    the older-daemon fallback broken, without touching the absent-key path
perl -0pi -e 's/if \(own\) return own;/return own ?? "WRONG";/' \
  shell/src/lib/agent-prompt.ts                                          # expect 1 of 68
# h. the review loop as DRY-94 first wrote it, before it named CI or nits. By hand
#    rather than a perl over two multi-line constants, and NOT by naming a commit —
#    a branch commit stops being reachable once the PR is squashed, which is how
#    the recipes above rotted. In daemon/src/agent-prompt.ts set
#      REVIEW_LOOP = `open a PR, attach it to the ticket, and address the CI
#        reviewer's comments until it reports nothing blocking. Bound that loop: at
#        most 3 review rounds, and stop waiting if none has landed 20 minutes after
#        a push — the reviewer is advisory and declines most re-reviews, so comment
#        "@claude review" on the PR if you want another.`
#      HAND_BACK   = `Then hand back with whatever is still outstanding.`
#    (and `full`'s "Do not merge it: …" tail, which is stated in the same terms).
#    Copy the file aside first and restore with `cp`.                     # expect 12 of 68
#    (restart the rig daemon). Exactly the twelve `loopChecks` tripwires — CI, nits,
#    the bound covering a pending check, and the conditional hand-back, for the
#    decision, full and built-in evidence prompts. Nothing else fails, which is the
#    point: they are the only checks that read the loop's WORDS.

# DRY-101 the desk reloads as it was left. Merge not written down, for the reason the
# other recipes give — find it from the file that arrived with it:
#   git log --diff-filter=A --format=%h -- scripts/verify/desk-restore.mts
# daemon/src AND shell/src, because the fix is a pair (the daemon records the pairing,
# the dismissal and the replay size; the shell reads them). The shell is picked up by
# Vite at once; the DAEMON needs the rig restarted. Two things the checkout will not do:
# it leaves 004_session_dismissed.sql in place (harmless — a column nothing writes — but
# use a FRESH database container for the pre-fix run so the ledger is honest), and it
# STAGES the revert, so restore with `git checkout HEAD -- daemon/src shell/src` and
# confirm with `git status` before committing anything.
git checkout <that commit>~1 -- daemon/src shell/src
(cd daemon && node --import tsx ../scripts/verify/desk-restore.mts)  # file: 13 of 37; database: 26 of 46
git checkout HEAD -- daemon/src shell/src

# DRY-102 the bar says the kind with the dot's shape. Shell only, so Vite picks the
# revert up at once and the rig stays up. Find the merge the same way:
#   git log --diff-filter=A --format=%h -- scripts/verify/window-bar.mts
# Only the two components — reverting all of shell/src would be the same result today
# and a different one the day something else there changes. It STAGES the revert too.
git checkout <that commit>~1 -- shell/src/components/WindowFrame.vue shell/src/components/RunRail.vue
(cd daemon && node --import tsx ../scripts/verify/window-bar.mts)  # 21 of 25, then the Docked step throws:
                                                                    # it finds the shell by its dot's tooltip
git checkout HEAD -- shell/src/components/WindowFrame.vue shell/src/components/RunRail.vue
```

The prefill recipe is the fourth to rot, and its own comment says so a line
above — reverting `App.vue` to before DRY-88 also removes the DRY-82 palette
that round 3 clicks, so the run now aborts there rather than reporting a count.
What it reaches still discriminates (4 failures of the 10 checks it runs, all in
rounds 1-2). Repairing it would mean rewriting round 3 against a two-ticket-old
desk, which is why the DRY-94 mutation above is a mutation and not a checkout.

The sidebar and epic-children counts are what DRY-80's re-run actually observed;
`roam`'s 6 is inherited and was not re-measured. Note the two halves of this
file disagreed about epic-children — 5 here, 10 in
[its own section](#expanding-an-epic-to-its-children-dry-83) — and 10 is the
right one. A count that drifts in the safe direction is how the next
re-validation gets read as a regression, which is the same warning the `perl`
recipes below carry.

`run-result.mts` (DRY-63) is deliberately absent from that block, because while
it is written `main` genuinely *is* the pre-fix tree — the recipe in its own
header says `git show main:daemon/src/server.ts > daemon/src/server.ts`, which
is the state every recipe above was written in and the state all of them rotted
out of. **Whoever merges it owes this section the replacement**, naming the
commit before its own merge, or the same false green happens a fourth time.

Two things about that recipe are worth copying rather than the count. It
restores with `cp` from a copy taken first, not `git checkout` — a `checkout`
leaves the revert **staged**, and the next commit carries it. And the daemon has
to be restarted between the two runs: the rig above starts it without `--watch`,
so unlike the Vite harnesses nothing picks up the swapped file on its own, and a
run started against the old process reports the result you were hoping for.

`sweep.mts` has no pre-DRY-60 file to check out — there was no sweep to break —
so it was validated by breaking its load-bearing rules instead, a line each.
Worth re-checking after any change to `sweepFinished` or the rail's density:

```sh
# (1) the failure guard, and the "only while somebody is looking" gate
perl -0pi -e 's/return s\.status === "exited" && !s\.failure;/return s.status === "exited";/' \
  shell/src/composables/runState.ts
perl -0pi -e 's/if \(visible\) finishedSeenAt\[session\.id\] \?\?= at;/finishedSeenAt[session.id] ??= at;/' \
  shell/src/App.vue
(cd daemon && node --import tsx ../scripts/verify/sweep.mts)       # expect 4 failures, incl. the failed run being swept
git checkout HEAD -- shell/src/App.vue shell/src/composables/runState.ts

# (2) the countdown's row, and both of the sweep's own exemptions
perl -0pi -e 's/\.card\.compact\.clearing \.meta,\n\.card\.tile\.clearing \.meta \{[^}]*\}\n//' \
  shell/src/components/RunRail.vue
perl -0pi -e 's/if \(userFocusedId\.value === session\.id \|\| win\?\.minimized\) continue;/if (wm.focusedId.value === session.id) continue;/' \
  shell/src/App.vue
(cd daemon && node --import tsx ../scripts/verify/sweep.mts)       # expect 4: C's fit check, and 3 of D's
git checkout HEAD -- shell/src/App.vue shell/src/components/RunRail.vue
```

Vite hot-reloads, so no restart is needed between the two runs. Give it a
second or two to do so — a run started too soon tests the tree you just
replaced and reports the result you were hoping for.

**Check that each `perl` actually matched**, because a substitution that hits
nothing is silent and the run that follows is just the harness passing. Recipe
(1) shipped broken for exactly this reason: it patched `if (!visible) continue;`,
which was refactored into two guards one commit later, so the second break
became a no-op and "expect 4" quietly meant 2 — a documented expectation that is
wrong in the safe direction, which is how the next re-validation gets read as a
regression. `grep -c` the replacement before running.

**Commit first.** `checkout main -- <paths>` overwrites the working tree, and
the `checkout HEAD --` that restores it only knows about the last COMMIT — so
any uncommitted edit in those paths is gone, silently, with no stash to recover
it from. (Written down because it happened: a round of review fixes, discarded
by the step meant to validate them.)

**Not `git stash push -- <paths>`** as the way around that. On a committed
branch the tree is clean, so it saves nothing, exits 0, and the run you thought
was testing `main` tests your own code and prints "all passed" — the exact false
green this section exists to prevent. The `checkout HEAD --` at the end is also
what puts the index back, so nothing is left staged.

## Overrides

`SHELL_URL`, `DAEMON`, `PROXY` for the browser harnesses; `PROXY_PORT` /
`TARGET_PORT` for `proxy-http.mts` and `proxy-tracker.mts` (`BREAK_PATH` too, if
some other route ever needs the same treatment); `PG_PROXY_PORT` / `PG_PORT` /
`CONTROL_PORT` for `proxy-tcp.mts`; `PG_URL` / `PG_CONTAINER` for `drift.sh`;
`DAEMON_URL` / `STUB_URL` for `tracker-cache.mts` and `tracker-deadline.mts`,
plus `LIST_TIMEOUT_MS` / `REQUEST_TIMEOUT_MS` for the latter — those two are the
harness being TOLD the daemon's two deadlines, not setting them, so they must
match the `DRYDOCK_TRACKER_*` values the daemon booted with. The whole file is an
argument about which of the two ended a pull; told the wrong numbers it makes
that argument confidently and wrongly.

**Except in that harness's discriminator run**, which is the one place the two
deliberately disagree: the daemon boots with `DRYDOCK_TRACKER_LIST_TIMEOUT_MS=0`
and the harness KEEPS `LIST_TIMEOUT_MS=3000`, because it is being told the
deadline the daemon is supposed to have and is measuring its absence. Zeroing it
there instead would trip the refuse-to-run gate and report "rig not usable" on
the one run that proves the harness discriminates (review).

**`DAEMON` must point at whatever `proxy-http.mts` forwards to.** Getting that
wrong makes the harness assert against a different daemon than the browser is
driving, which looks exactly like a product failure and isn't one.

## Under `auto` and `dontAsk` the CLI decides (DRY-129)

`hands-off.mts`: those two modes get no decision from the hook, their rows do
not read `approved`, a call `auto` blocks reads `denied`, and a gate the CLI has
given up on closes without failing the run. It starts its own daemon on :4410.
Run it when touching the `/hook/*` routes or the hook lists in
`daemon/src/hooks.ts`.

```sh
(cd daemon && node --import tsx ../scripts/verify/hands-off.mts)              # 46 passed, 0 failed
(cd daemon && STUB_ONLY=1 node --import tsx ../scripts/verify/hands-off.mts)  # no real CLI, nothing billed
```

The second tier makes four short `claude -p` calls. It provokes the classifier
with an `autoMode.hard_deny` rule of its own against creating `canary*` files,
so nothing it attempts can do harm. Against 2799059 (`DAEMON_ROOT`): **21
passed, 25 failed**.

Only the interactive CLI shows the prompt after repeated blocks and the
two-minute countdown, so those were checked by hand (2.1.345 and 2.1.358); see
`docs/decisions/dry-129-hands-off-modes.md`.

## Under `acceptEdits` the CLI decides an edit (DRY-141)

`accept-edits.mts`: an edit gets no decision from the hook and its row does not
read `approved`; the CLI's question about one raises one gate. It starts its own
daemon on :4450. Run it when touching `/hook/pretooluse`, `EDIT_TOOLS` or the
hook lists in `daemon/src/hooks.ts`.

```sh
(cd daemon && node --import tsx ../scripts/verify/accept-edits.mts)              # 135 passed, 0 failed
(cd daemon && STUB_ONLY=1 node --import tsx ../scripts/verify/accept-edits.mts)  # 87, no real CLI
```

The second tier drives `claude -p` (short haiku calls) over edits inside the
working directory, outside it and to `.git` and `.claude/settings.local.json`,
with the hooks and without, all in a scratch repo. 135 on 2.1.345 and 2.1.358.
Against 5a1ea54 (`DAEMON_ROOT`): **93 passed, 42 failed**, or 63 and 24 with
`STUB_ONLY=1`. An interactive session's dialog is not covered.

## A session's tool calls and model (DRY-110)

`GET /api/sessions/:id/tools`, the `tool-call` event and `SessionInfo.model`.
It starts and kills its own daemons (two claims are about a restart) and POSTs
the hook bodies itself, so no real CLI runs.

```sh
docker run -d --rm --name dry110-pg -e POSTGRES_PASSWORD=dry110 \
  -p 127.0.0.1:55420:5432 --tmpfs /var/lib/postgresql/data postgres:17-alpine
mkdir /tmp/d110-base && git archive 43832de daemon | tar -x -C /tmp/d110-base
ln -s "$PWD/node_modules" /tmp/d110-base/node_modules
ln -s "$PWD/daemon/node_modules" /tmp/d110-base/daemon/node_modules
(cd daemon && BASE_ROOT=/tmp/d110-base \
  DRY110_DATABASE_URL=postgres://postgres:dry110@127.0.0.1:55420/postgres \
  node --import tsx ../scripts/verify/tool-history.mts)
docker stop dry110-pg
```

Without `DRY110_DATABASE_URL` section 9 (another account gets 404) SKIPS;
without `BASE_ROOT` so does section 10 (an older daemon does not read the
sidecar as a session). A skip does not touch the exit code: **60 passed, 0
skipped** is the full run.

### Making sure this one still discriminates

`DAEMON_ROOT=/tmp/d110-base` against the unpatched daemon: **10 passed, 50
failed**. The ten are the negatives (nothing is listed, so nothing leaks).

One mutation at a time in `daemon/src/`, restored with `cp`. Commit first, and
never commit during the sweep.

| mutation | fails |
|---|---|
| `record` ignores `tool_use_id` | 6 |
| a Bash target is the command line | 5 |
| the shape masks are not applied | 2 |
| a WebSearch query is shown | 2 |
| a Glob pattern is shown | 2 |
| `restore` leaves `waiting` rows alone | 3 |
| `adopt` does not restore | 6 |
| the route skips `sessionFor` for a known id | 1 |
| the events are not filtered by `visibleTo` | 1 |
| the sidecar is named `.tools.json` | 4 |
| `forget` keeps the sidecar | 2 |
| a subagent's model is accepted | 2 |
| a supervised timeout is recorded `approved` | 1 |
| a failed sidecar write throws | 1 |
| the list is served oldest first | 7 |

The route mutation has to keep answering for an unknown id
(`manager.get(id) ?? sessionFor(…)`): a bare `manager.get` hangs the request and
stops the run early, which looks caught and measures nothing.

## mcp-gate.mts (DRY-113, DRY-119, DRY-123)

A call that would prompt raises a Drydock gate, for an MCP tool and for any
built-in one the first gate leaves out; one the user already allowed does not. A
gated call the CLI asks about again takes one approval. Starts its own daemons on :4520 (`PORT` overrides).

```sh
(cd daemon && node --import tsx ../scripts/verify/mcp-gate.mts)
```

Sections 1-5 and 16 run the hook commands out of the daemon's settings file, with
no CLI. Sections 6-15 and 17-19 drive a real `claude` (haiku, a few short turns) against
`stub-mcp.mts`; `STUB_ONLY=1` skips them. Sections 17-19 add an `ask` rule to the
settings files of the run's own daemon. `REAL_CWD` must be a directory the CLI
already trusts, and it defaults to this checkout.

**105 passed** is the full run (about four minutes), **69** with `STUB_ONLY=1`.
On 2.1.345 and 2.1.358.

### Making sure this one still discriminates

The counts down to the DRY-123 ones were measured when the full run was 64 checks.
`DAEMON_ROOT` against the unpatched daemon:

```sh
mkdir /tmp/d113-base && git archive 5129e90 daemon | tar -x -C /tmp/d113-base
ln -s "$PWD/node_modules" /tmp/d113-base/node_modules
ln -s "$PWD/daemon/node_modules" /tmp/d113-base/daemon/node_modules
```

**14 passed, 50 failed**. The fourteen are the negatives (nothing is asked, the
tool never runs) and what the CLI does by itself. Against `49bbde0`, which gates
MCP tools only: **46 passed, 18 failed**.

One mutation at a time, in a copy of `daemon/` passed as `DAEMON_ROOT`, with
`STUB_ONLY=1`:

| mutation | fails |
|---|---|
| no `PostToolUse` hook | 4 |
| a closed connection is ignored | 2 |
| `dontAsk` is treated like any mode | 1 |
| the gate's `curl` stays at `-m 590` | 1 |
| the hook's lifetime follows the gate timeout | 1 |
| a gate does not take over the reported row | 3 |
| an always-allowed call does not take it over | 1 |
| `callFinished` ignores `tool_use_id` | 1 |
| `callFinished` ignores the input | 2 |
| only MCP tools are gated on `PermissionRequest` | 9 |
| only MCP calls report that they finished | 3 |
| the matcher's inner `$` is missing | 2 |
| `AskUserQuestion` is gated | 2 |
| an approved plan is a plain allow | 1 |
| a finished plan is matched by its input | 1 |

For DRY-123, against `711a02f`: **75 passed, 30 failed**. One mutation at a time,
`STUB_ONLY=1`:

| mutation | fails |
|---|---|
| an approval is not used up | 3 |
| the input is left out of the match | 3 |
| the tool is left out of the match | 2 |
| the subagent is left out of the match | 4 |
| a new call keeps the old answer | 1 |
| a finished call keeps its approval | 2 |
| any identical call finishing drops it | 1 |
| the turn ending keeps them | 1 |
| a denial leaves an approval behind | 1 |
| a mode's allow counts as a person's | 4 |
| a timed-out gate is raised again | 2 |
| the gate does not take over the row | 4 |
| `Monitor` is not in the first matcher | 3 |
| gated tools are not on `PermissionRequest` | 29 |
| gated tools do not report finishing | 4 |

## hook-settings.mts (DRY-114)

Each daemon has its own `--settings` files, and an agent keeps its hooks across a
second daemon, a restart, an upgrade and a rollback. Starts its own daemons on
:4521 and :4522 (`PORT` / `OTHER_PORT`), both with one private `TMPDIR`.

`BASE_ROOT` is a checkout from before the change:

```sh
mkdir /tmp/d114-base && git archive 5129e90 daemon | tar -x -C /tmp/d114-base
ln -s "$PWD/node_modules" /tmp/d114-base/node_modules
ln -s "$PWD/daemon/node_modules" /tmp/d114-base/daemon/node_modules
(cd daemon && BASE_ROOT=/tmp/d114-base node --import tsx ../scripts/verify/hook-settings.mts)
```

Section 6 drives a real `claude` (haiku, three short turns) from the old daemon
into the new one; `STUB_ONLY=1` skips it. `REAL_CWD` must be a directory the CLI
already trusts, and it defaults to this checkout. Without `BASE_ROOT`, sections
4 to 6 SKIP.

**25 passed** is the full run.

### Making sure this one still discriminates

`DAEMON_ROOT=/tmp/d114-base BASE_ROOT=/tmp/d114-base`: **18 passed, 7 failed**. The files are rewritten or in the
wrong place; the gates still work, as they must on both sides of the change.

One mutation at a time to where `hooks.ts` puts the files, in a copy of `daemon/`
passed as `DAEMON_ROOT`, with `STUB_ONLY=1`:

| mutation | fails |
|---|---|
| one directory shared by every port | 4 |
| directly in the sessions dir | 3 |
| the unattended file is renamed | 2 |
| a new directory at each boot | 2 |
| a failed write is thrown | 2 |

## gate-lifetime.mts (DRY-120)

An unattended run's gate can be answered for as long as it is shown. Runs the
daemon's own hook commands with every limit divided by 300, so ten minutes is two
seconds, and checks what the hook prints. Starts its own daemons on :4530
(`PORT`) and, for the long part, :4531 (`LONG_PORT`). About 80 seconds.

```sh
(cd daemon && node --import tsx ../scripts/verify/gate-lifetime.mts)
(cd daemon && LONG=only node --import tsx ../scripts/verify/gate-lifetime.mts)
```

`LONG=only` drives a real `claude` (haiku, one short turn) and approves its gate
after **eleven real minutes**, because only the CLI can show that it lets a hook
wait that long. `REAL_CWD` as above.

**21 passed**, and **5** for the long part.

### Making sure this one still discriminates

`DAEMON_ROOT` against a checkout from before it (`68be562`, set up as for
DRY-113): **10 passed, 11 failed**, and **4 passed, 1 failed** for the long part, where
the approval is accepted and the command never runs.
One mutation at a time:

| mutation | fails |
|---|---|
| the unattended hook waits as long as the supervised one | 4 |
| a closed connection is ignored | 9 |
| the deadline goes when an old hook runs out | 2 |
| the new hook is taken for an old one | 1 |
| an MCP hook without the header is taken for the ten-minute one | 1 |
| the kept deadline ignores a take-over | 1 |
| the kept deadline ignores that the run has ended | 1 |

## A token that can only watch (DRY-106)

`read-token.mts` runs its own daemons, in each auth mode and on both state tiers,
and compares a read token with the owner on the same requests. It takes the route
list out of `server.ts` and fails if it meets a `pathname` it can't account for,
so a new route is covered without editing it. Side by side, about 20 seconds:

```sh
docker run -d --rm --name dry106-pg -e POSTGRES_PASSWORD=dry106 \
  -p 127.0.0.1:55416:5432 --tmpfs /var/lib/postgresql/data postgres:17-alpine      # throwaway: it creates databases
export DRY106_DATABASE_URL=postgres://postgres:dry106@127.0.0.1:55416/postgres
port=4422
for only in script off single off-pg single-pg multi-pg; do
  (cd daemon && ONLY=$only PORT=$port node --import tsx ../scripts/verify/read-token.mts \
     > /tmp/read-token-$only.txt; tail -1 /tmp/read-token-$only.txt) &
  port=$((port + 3))
done; wait
docker stop dry106-pg
```

Without the database the three `-pg` runs SKIP, `multi` among them. The full run is
**14 + 102 + 101 + 102 + 101 + 105 = 525 passed**.

`read-token-note.mts` checks the ticket panel's line in a browser. It uses the
single and multi halves of the DRY-27 rig above, each daemon also started with a
`DRYDOCK_ACCESS_TOKENS_FILE`, given here as `SINGLE_TOKENS` and `MULTI_TOKENS`. It
writes and deletes those files. With no token file `auth.mts` must pass unchanged.

### Making sure this one still discriminates

Break a COPY of `daemon/` (with `node_modules` linked, as for DRY-110) and point
`DAEMON_ROOT` at it. Failures per run, in the order above:

| broken copy | script | off | single | off-pg | single-pg | multi-pg |
|---|---|---|---|---|---|---|
| a reader falls through to the main chain | 1 | 6* | 17* | 6* | 17* | 17* |
| `mayDrive` from `ownedBy` decides a reader's frames | 0 | 4 | 4 | 4 | 4 | 0 |
| `gate-resolved` goes to a reader unfiltered | 0 | 2 | 2 | 2 | 2 | 2 |
| the auth-off check comes before the token check | 1 | 7* | 0 | 7* | 0 | 0 |
| `watchable` is always true | 0 | 12 | 12 | 12 | 12 | 12 |
| the replay counts toward the backlog | 0 | 1 | 1 | 1 | 1 | 1 |
| connected readers are kept while the token file is unreadable | 0 | 2 | 2 | 2 | 2 | 2 |

`*` stopped early: the reader got in and killed the session the rest is about. The
zeros are why every mode is run: `ownedBy` really is false for a stranger in
`multi`, and the auth-off check only matters with auth off.

## A token that can only answer (DRY-109)

`answer-token.mts` raises real gates through the hook endpoint and checks what the
hook is told, since that is what an agent acts on. It shares `access-rig.mts` with
`read-token.mts`: the same database, variables and side-by-side loop as above, with
the other script's name. About 10 seconds.

The full run is **7 + 69 + 69 + 69 + 69 + 78 = 361 passed**. `ONLY=owner` checks
that the owner's use of the route has not changed, and passes (10) with
`DAEMON_ROOT` at a daemon from before DRY-109 as well.

### Making sure this one still discriminates

Broken copies as above. Failures, the same in all five runs except where noted:

| broken copy | failures |
|---|---|
| `always` is ignored instead of refused | 4 |
| the ticket check is removed | 6 |
| a read token is let in to answer | 2 |
| `answeredBy` is optional | 4 |
| token, session and kind of run are checked only before the body is read | 15 |
| a private run can be answered | 8 in `multi`, 0 elsewhere |
| a supervised run can be answered | 4 |
| no default reason is given | 3 |
| a half-sent body is acted on | 12 |

## A `ddstart_` credential not on file is refused (DRY-138)

`start-prefix.mts` asks every route in `server.ts`, and an upgrade on each, with a
`ddstart_` credential that is on no file, in the header and in the URL: with no
token file, then with an unexpired `start` record on it for another token. What
an issued one can do is `ticket-runs.mts`. Same rig, database and
variables as `read-token.mts`; it takes `PORT` and `PORT+1`. About 40 seconds.

```sh
(cd daemon && PORT=4422 node --import tsx ../scripts/verify/start-prefix.mts)
```

The full run, as one process, is **5 + 39 × 5 + 1 = 201 passed**. Run side by side with
`ONLY=`, as for `read-token.mts`, each mode repeats the log check: 5 + 40 × 5 = 205.

### Making sure this one still discriminates

Broken copies as above. Failures, measured with the DRY-138 form of the harness,
whose record on file was the credential's own; since DRY-139 that token is a real
one and is meant to be let in:

| broken copy | off | single | off-pg | single-pg | multi-pg |
|---|---|---|---|---|---|
| `daemon/` from before DRY-138 (2799059) | 32* | 31 | 32* | 31 | 30 |
| `start` added to `PREFIXES`, the old `reader.ts` | 3 | 3 | 3 | 3 | 3 |
| `start` added to `PREFIXES` only | 1 | 1 | 1 | 1 | 1 |

`*` the credential was taken for the owner's and killed the session.

## Which database errors start the cooldown (DRY-116)

`store-errors.mts` holds both halves. A statement the database rejected (a taken
account name, a NUL byte in a login name or a saved desk, a deadlock, a server
limit) leaves `/healthz` ok
and the next login working. A database that cannot be used (missing table,
statement timeout, failed migration, stopped container) still cools down, and
the window still widens 10s → 20s → 30s.

```sh
docker run -d --name dry116-pg -e POSTGRES_PASSWORD=dry116 \
  -p 127.0.0.1:55426:5432 postgres:17-alpine
(cd daemon && DRY116_PG_CONTAINER=dry116-pg \
  DRY116_DATABASE_URL=postgres://postgres:dry116@127.0.0.1:55426/postgres \
  node --import tsx ../scripts/verify/store-errors.mts)
docker rm -fv dry116-pg
```

It drops the database's `public` schema and stops the container, so give it one
of its own, without `--rm`. It takes about two minutes: the windows are
constants, so it waits them out. The full run is **42 passed**.

The outage here is a `docker stop`, which refuses instantly. That is enough to
say which errors cool and nothing about what an outage costs in time; the
partition is `timings.mts`.

### Making sure this one still discriminates

```sh
mkdir /tmp/d116-base && git archive 5129e90 daemon package.json | tar -x -C /tmp/d116-base
ln -s "$PWD/node_modules" /tmp/d116-base/node_modules
ln -s "$PWD/daemon/node_modules" /tmp/d116-base/daemon/node_modules
```

`DAEMON_ROOT=/tmp/d116-base` against the unpatched daemon: **26 passed, 16
failed**. Six are the taken name, five the NUL bytes, four the raised 40P01 and
54000, and one the backoff that a rejected statement should have reset.


One mutation at a time, each on a copy of the tree passed as `DAEMON_ROOT`:

| mutation in `postgres.ts` | fails |
|---|---|
| a migration error is classified like a query error | 1 |
| a rejected statement leaves the cooldown state alone | 1 |
| class 42 counts as a healthy answer | 2 |
| classes 40 and 54 are dropped from the list | 4 |
| an error with no SQLSTATE counts as a healthy answer | 5 |

## presence.mts (DRY-107)

A session on a ticket reports working, waiting and done to Switchyard, and a
tracker in trouble never holds a session up. Starts its own daemons on :4540
(`PORT` overrides) and a stand-in Switchyard on the port after it, which checks
every body against the shipped contract. No real tracker is contacted. Run it when
touching `presence.ts`, the run-end comment, or how a session waits, ends or is
adopted.

```sh
(cd daemon && node --import tsx ../scripts/verify/presence.mts)
```

**57 passed**, in about a minute. `DAEMON_ENV` adds to the daemon's environment;
with a throwaway `DRYDOCK_DATABASE_URL` in it the count is the same.

Section 4 waits for the ended sessions' sockets to go before it starts the next
daemon. Without that the daemon may adopt them as running, which is another path.
`boot-during-exit.mts` is the one that boots inside that window.

### Making sure this one still discriminates

`DAEMON_ROOT` against the unpatched daemon (`bebb3a1`): **3 passed, 53 failed**. The three
are the daemons that should say nothing. It takes a few minutes, because every
missing report is waited for.

One mutation at a time, in a copy of `daemon/` passed as `DAEMON_ROOT`:

| mutation | fails |
|---|---|
| no heartbeat | 13 |
| any input ends a wait | 1 |
| a gate handed back to the terminal counts as working | 1 |
| a finished call does not end that wait | 1 |
| what it waits for is not restored after a restart | 1 |
| an adopted session is not reported until it changes | 3 |
| ended while down with its handoff written: not reported | 1 |
| plain shells report too | 2 |
| `done` does not wait for the comment | 4 |
| every unattended ending claims a comment | 8 |
| a run that was taken over still claims one | 1 |
| a lost failure comment leaves an earlier claim standing | 1 |
| so does a failure while the daemon was down | 1 |
| the comment is not remembered across a restart | 2 |
| a second comment after a restart | 1 |
| `done` is not retried | 2 |
| 409 is not answered with `resume` | 1 |
| 401, 403 and 404 do not stop a session's reports | 3 |
| a report may take a minute | 4 |
| `/healthz` counts presence failures | 1 |

## boot-during-exit.mts (DRY-125)

A daemon that boots while a supervisor is on its way out writes that ending down:
handoff, comment, `done`, index files gone. One that meets a supervisor which is
alive but drops it, or answers badly, leaves its files alone. Starts its own
daemons on :4710 (`PORT` overrides) and a stub tracker on the port after it.
Linux only. Run it when touching `reclaim`, `supervisor/link.ts` or how a
supervisor exits.

```sh
(cd daemon && node --import tsx ../scripts/verify/boot-during-exit.mts)
```

**55 passed**, in about ten seconds. Three real supervisors are SIGSTOPped inside
their last 250 ms and resumed once the new daemon has dialled them, so nothing
depends on timing luck. The rest are stand-in sockets beside hand-written index
files. The history entry is not covered: it needs a database.

### Making sure this one still discriminates

`DAEMON_ROOT` against the unpatched daemon (`6c4dc35`): **25 passed, 30 failed**.

One mutation at a time, in a copy of `daemon/` passed as `DAEMON_ROOT`:

| mutation | fails |
|---|---|
| any connect error goes on to the record, if there is one | 6 |
| a drop goes on without a record | 5 |
| every connect error goes on | 14 |
| a clean close is not counted as a drop | 8 |
| EPIPE and ECONNRESET are not counted as drops | 21 |
| a disposed link still redials | 1 |
| `forget()` in place of `forgetFiles()` | 6 |

## early-hooks.mts (DRY-124)

A hook fired while its session is still being spawned waits and is then answered,
on every `/hook/*` route. Nothing shows the session meanwhile, an id nobody is
spawning is answered at once, a wrong key is still refused, and a client that
leaves, an agent that exits and a spawn that fails leave no gate and no waiter.
Starts its own daemon on :4700 (`PORT` overrides) and a stub tracker on the port
after it. Linux only. Run it when touching `SessionManager.create`, a `/hook/*`
route or `askUntilClosed`.

```sh
(cd daemon && node --import tsx ../scripts/verify/early-hooks.mts)
```

**50 passed**, in about ten seconds. A preload holds each supervisor's `listen`,
so the spawn cannot finish while the stand-in `claude` runs the real hook
commands. A `curl` shim traces them, which is how the quiet hooks' status is
read. For the exit cases the daemon is also SIGSTOPped, so the exit is waiting
for it when it attaches. The history row is checked against a stand-in store with
a slow insert.

Since DRY-127 a failed spawn also stops the hook's own processes, so the failed
spawn case starts its hook where the stop cannot trace it (`--stub-escape`).

### Making sure this one still discriminates

`DAEMON_ROOT` against the unpatched daemon (`3ff0daa`): **28 passed, 22 failed**.

One mutation at a time, in a copy of `daemon/` passed as `DAEMON_ROOT`:

| mutation | fails |
|---|---|
| `whenRegistered` does not wait | 21 |
| any id waits for every spawn under way | 1 |
| the gate routes look the session up before reading the body | 1 |
| a failed spawn does not release its waiters | 3 |
| a gate is raised for an agent that has exited | 4 |
| a gate is left up for a hook that has gone | 2 |
| `sessionstart` does not wait | 4 |
| the agent id is not written behind the row's insert | 1 |

## confirmed-stop.mts (DRY-127)

A spawn that times out leaves no process behind, a daemon restarted while a
supervisor is still starting adopts it, an orphaned agent that ignores hang-up
is stopped at boot, and another daemon's sessions are left alone even when they
carry the dead session's `DRYDOCK_SESSION_ID`. A supervisor lost while the
daemon is up is stopped before the ending is announced, and announced once,
through kills, shutdowns and stops that cannot be confirmed. A stop that stalls
still sends SIGKILL, one failed look at `/proc` does not end it, and every stop
answers; a boot whose looks for a supervisor fail neither skips the session nor
takes it for dead (DRY-143). Starts its own daemons on :4730 (`PORT` overrides) and the
port after it, and a stub tracker on the one after that, and refuses to start if
any of the three is taken. Linux only, no CLI, real tracker or browser. Run it when
touching `daemon/src/supervisor/stop.ts`, `SupervisorLink.start` or `recover`,
or `SessionManager.reconcile`.

```sh
(cd daemon && node --import tsx ../scripts/verify/confirmed-stop.mts)
```

**124 passed**, in a little over two minutes. A loaded machine can be slow to start an
agent, so the daemons wait 30 s for a supervisor except where a check needs the
timeout. A failed section prints what the daemons logged about its sessions, and
a failed run keeps their logs (`KEEP=1` keeps everything).

The code under test signals processes. While changing it, run the harness in a
container, where `/proc` holds only what the harness started:

```sh
root=$(git rev-parse --show-toplevel)
node=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
docker run --rm --init --network none --user "$(id -u):$(id -g)" \
  -v "${node}:${node}:ro" -v "${root}:${root}:ro" -w "${root}/daemon" \
  -e PATH="${node}/bin:/usr/bin:/bin" ubuntu:24.04 \
  node --import tsx ../scripts/verify/confirmed-stop.mts
```

### Making sure this one still discriminates

`DAEMON_ROOT` against `831ad58`, before DRY-143: **99 passed, 25 failed**, in
sections 6 and 14. Against `3b39dcb`, its first cut: **111 passed, 13 failed**.
Mutations of DRY-143's code, one at a time (counted before the last check was
added, except "a look that worked clears nothing" and "the wait at boot takes
unknown for none"):

| mutation | fails |
|---|---|
| the wait counted from the start again | 4 |
| gives up before signalling | 23 |
| may give up on a look that found nothing | 2 |
| the wait starts only once a signal gets through | 14 |
| never gives up on survivors | 14 |
| a failed look ends the stop | 10 |
| a failed look keeps the count of empty ones | 2 |
| the wait ignores the first failed look | 1 |
| failing looks never end the stop | 4 |
| a look that worked clears nothing | 1 |
| no extra look once past the deadline | 1 |
| `supervisorPids` looks once | 4 |
| `supervisorPids` answers none when it cannot look | 1 |
| the wait at boot takes unknown for none | 1 |
| boot stops a listened session it cannot look for | 1 |

Under load, in containers of 1.5 to 3 CPUs running 6 to 24 busy loops beside the
harness: 12 of 12 runs **124 passed**. The same loop failed 6 of 20 before
DRY-143 gave supervisors 30 s to start.

The rest was measured with DRY-127's harness, of 87 checks.

`DAEMON_ROOT` against the unpatched daemon (`2799059`): **33 passed, 46
failed** (it has no function to call, so section 6 is one failure). Against
`0e06934`, which stopped nothing under a live daemon: **59 passed, 28 failed**,
all in sections 7 to 13.

One mutation at a time, in a copy of `daemon/` passed as `DAEMON_ROOT`:

| mutation | fails |
|---|---|
| no environment search | 33 |
| supervisors not asked before environments | 2 |
| no SIGKILL | 33 |
| no wait at boot for a starting supervisor | 3 |
| a supervisor recording elsewhere is not refused | 2 |
| one that had listened is stopped at boot too | 2 |
| a failed spawn is not stopped | 3 |
| no stop under a live daemon | 28 |
| stops even when there is an exit record | 1 |
| files removed although the stop was not confirmed | 9 |
| boot ignores `<id>.ended` | 4 |

## hook-origin.mts (DRY-131)

`/hook/*` is answered for this machine only, and terminal sockets are pinged.
For each way of binding, a real hook command out of the daemon's settings file
raises a gate and hears the answer. From a container, and from this machine's LAN
address against `0.0.0.0`, all six routes are refused with the body held back.
In a container's own network, `local-peer.ts` is bound to one address while
others connect to its measuring port first and the machine's address changes.
Run it when touching `daemon/src/local-peer.ts`, a `/hook/*` route, the
`DRYDOCK_DAEMON_URL` an agent is given, or either WebSocket server.

```sh
(cd daemon && node --import tsx ../scripts/verify/hook-origin.mts)
```

Daemons on :4440-4448 (`PORT`), about a minute, Linux only. It briefly binds
`docker0`, the LAN address and, with sign-in on, every address. The container
checks want docker, `node:22` and `alpine`. `DRY131_DATABASE_URL` (a throwaway Postgres)
adds the round trip on that backend, `multi` included.

**94 passed**, with the database.

### Making sure this one still discriminates

`DAEMON_ROOT` against the unpatched daemon (`24a51a3`): **51 passed, 21 failed**.
The rule's own checks and the container-network ones collapse into a failure each
there, so the total is smaller. The 21 are those two, four for the ping and
fifteen for foreign callers.

Against the first cut of this change (`3e18b58`), which took whatever connected
first and added to a list: **86 passed, 8 failed**.

## An unattended run in a mode that asks (DRY-96)

Run both when touching the spawn route's mode or `acceptGates` handling,
`launchPermissionMode`, the handoff's mode lines, or the launch panel's two run
buttons.

### unattended-gates.mts

The daemon's half: what is refused and that nothing is made, what starts as
before, how a gated run ends, and the mode in the handoff. Starts its own daemons
on :4470 and :4471 (`PORT` / `PORT2`), with a stand-in `claude` and a 4s gate
timeout.

```sh
(cd daemon && node --import tsx ../scripts/verify/unattended-gates.mts)
```

Section 6 asks a real `claude` what mode each set of flags puts it in and holds
the daemon to it. The prompt is blocked by the hook that reads the mode, so no
model is called. `STUB_ONLY=1` skips it. `REAL_CWD` must be a directory the CLI
already trusts, and it defaults to this checkout. Cases with a skip-permissions
flag run with `-p`, because an interactive CLI asks to accept bypass mode.

**80 passed** is the full run, on 2.1.358.

`DAEMON_ROOT` against the unpatched daemon (`831ad58`): **36 passed, 44 failed**.

### unattended-panel.mts

The panel, in Chromium and Firefox: the warning, the second press, a host whose
mode changed behind an open page, and an answer that is held back or arrives after
the panel moved on, and a held key. Also what the picker, the rail tooltip and
the Auto checkbox say each mode does, and the line the rail's gate panel adds
for a `Monitor` call (DRY-126). Starts its own daemon on :4480 (`PORT`) and Vite on :4481
(`SHELL_PORT`). `bunx playwright install chromium firefox` once per machine.

```sh
node --import tsx scripts/verify/unattended-panel.mts
```

**146 passed** (73 a browser). `SHOTS=<dir>` also writes screenshots.

`SHELL_ROOT` against the unpatched shell (`831ad58`): **8 passed, 10 failed**.
Each browser stops partway, at the first thing that isn't there.

Against the panel from before held Enter was ignored (`3796474`): **98 passed,
42 failed**, four of them a held Enter launching the run and the rest DRY-126's.

Against the shell from before DRY-126 (`528c0d9`): **108 passed, 38 failed**.

A browser has twice stopped at the 20 s wait for the sidebar, at least once on a
loaded host (load average about 18). The cause isn't known; rerun it alone.

## Starting a ticket's run (DRY-139)

`ticket-runs.mts` holds what a start token can and cannot do, over every route in
`server.ts` and each auth mode; that repeated, simultaneous and interrupted
starts put one agent on a ticket; every refusal; the limit; and a daemon killed
at each step of a start. Its own stand-ins for `claude`, Switchyard and `ssh`,
real git. Daemons on :4500-4502 (`PORT` moves them), Linux only, about five
minutes. `ONLY=a,b` runs some sections. The request and response examples it
checks are in `ticket-runs-examples/`.

The code under test signals processes, so run it in a container. The accounts and
Postgres sections need a throwaway database, and SKIP without one:

```sh
docker run -d --rm --name dry139-pg -e POSTGRES_PASSWORD=dry139 --tmpfs /var/lib/postgresql/data postgres:16-alpine
root=$(git rev-parse --show-toplevel)
node=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
docker run --rm --init --network container:dry139-pg --user "$(id -u):$(id -g)" \
  -v "${node}:${node}:ro" -v "${root}:${root}:ro" -w "${root}/daemon" \
  -e PATH="${node}/bin:/usr/bin:/bin" -e HOME=/tmp \
  -e DRY106_DATABASE_URL=postgres://postgres:dry139@127.0.0.1:5432/postgres \
  --entrypoint node node:22 --import tsx ../scripts/verify/ticket-runs.mts
docker rm -fv dry139-pg
```

**302 passed**, with the database.

### Making sure this one still discriminates

`DAEMON_ROOT` against the unpatched daemon (`6dc0093`): **32 passed, 217
failed** (sections stop early, so the total is smaller). Against the first cut
(`3107a2d`): **291 passed, 11 failed**, the four held pipes, the tool call of a
run that could not be stopped, the two starts while a look at the processes
fails, and the handoff's mode in four postures, which
that cut is too old (before DRY-96) to write. One mutation of
`ticket-runs.ts` at a time, in a copy of the tree:

| mutation | fails |
|---|---|
| the record is written only once the start settles | 7 |
| starts on one ticket do not queue | 2 |
| no second look for company before the spawn | 2 |
| the place under the limit is not taken in the same step as the count | 3 |
| `refused` without confirming the agent stopped | 14 |
| a run that could not be stopped is not refused its calls | 1 |
| the permission mode a hook names is not checked | 5 |

The installed CLI is not part of the harness. That 2.1.358 sends
`UserPromptSubmit` for the prompt the daemon types was checked once by hand, with
a throwaway daemon and a stand-in Switchyard.

## How a ticket's run ended (DRY-140)

`ticket-run-endings.mts` holds what the tracker is told about a started run and
when its session is closed: every ending, sent once across retries, an outage and
a restart; a turn a Stop hook sends back; a paused run; a session that was taken
over, typed in or resumed; and the close itself. Its own stand-ins for `claude`,
Switchyard and `ssh`, real git. Daemon on :4440 (`PORT` moves it, the stand-in is
on the port after), Linux only, about eight minutes. `ONLY=a,b` runs some
sections. Every wait is turned down by its knob. The accounts and history checks
need a throwaway database in `DRY106_DATABASE_URL`, and SKIP without one. The
code under test signals processes, so prefer a container, as for
`ticket-runs.mts`.

**101 passed**, with the database.

### Making sure this one still discriminates

`DAEMON_ROOT` against the unpatched daemon (`c1d872f`): **29 passed, 60 failed**
(sections stop early, so the total is smaller). Against the first cut
(`6192f3c`), `ONLY=answered,stuck`: **4 passed, 5 failed**, the late answer to a
gate and the close that is not tried again. One mutation at a time, in a copy
of `daemon/`, running only the sections named:

| mutation | sections | fails |
|---|---|---|
| `done` is not held for the ending | `delivery,happy-off` | 1 |
| a submitted line does not cancel the close | `linger` | 2 |
| a background task does not mean paused | `sendback,quiet` | 2 |
| a turn counts the moment it ends | `sendback` | 3 |
| a taken-over session is treated as unattended | `takeover` | 4 |

The installed CLI is not part of the harness. With 2.1.358, a throwaway daemon
and an ordinary unattended session (not a ticket run: the CLI would not trust a
scratch checkout), this was checked once by hand: `Stop` names a running
background shell in `background_tasks` and a scheduled prompt in `session_crons`;
`UserPromptSubmit` fires for the typed prompt, for the shell's completion and for
the scheduled prompt; and the terminal is silent while the agent waits on either.
It keeps drawing while a repo's own `Stop` hook runs (longest gap 0.46s; 1.08s
with reduced motion), while such a hook runs and then blocks (0.45s), and through
a 60 second foreground tool call (0.43s; 1.28s). To measure again, add a
`sleep 60` `Stop` hook in an uncommitted `.claude/settings.local.json` in the
session's directory and time the terminal's data frames.
`ScheduleWakeup`, a subagent's report and `StopFailure` were not tried.

## login-rate.mts (DRY-130)

Wrong passwords side by side are checked at a bounded rate, and the right one
still gets in meanwhile. Run it when touching `daemon/src/auth/guess-gate.ts`,
the login route or the password change route. Rig in the file's header: two daemons it starts itself and a
throwaway Postgres, about four minutes. `DEFAULTS=1` runs the shipped numbers.

| DRY-130's 40 checks | passed | checked in 30s (one password / accounts) |
|---|---|---|
| with the change | 40 | 153 / 154 at a 200ms interval; 33 / 33 as shipped |
| `DAEMON_ROOT` at 6e2d489 | 12 | 2428 / 1047, limit 156 |

The unpatched daemon fails 25 and skips the three checks that need the gate's
own file (it reports one in their place).

DRY-148 added 11: wrong current passwords on the password change route, and a
flood of empty sign-ins. 51 pass with it; at 9f3a4d3 seven of the 11 fail.

## browser-origin.mts and browser-origin-ui.mts (DRY-145)

With sign-in off, a browser page or a host name the daemon doesn't know is
refused. Run both when touching `daemon/src/browser-check.ts` or the order of
what `server.ts` does before its routes. Rigs in the files' headers.

`browser-origin.mts` makes its own requests (ports 4440-4448, under a minute,
in CI): one daemon bound to a Docker bridge address, others on loopback.
`browser-origin-ui.mts` drives Firefox and Chromium against dev and prod shells
on their real ports, inside a container, so it is run by hand.

| | with the change | unpatched daemon fails |
|---|---|---|
| `browser-origin.mts` (`DAEMON_ROOT`) | 156 | 71 |
| `browser-origin-ui.mts` (`DAEMON_SRC`) | 58 | 28 |

**Other browser rigs here:** a shell on any port but 5320 and 5321 needs
`DRYDOCK_ALLOWED_ORIGINS` on a daemon with no password, which the commands
above set.

## The contained run's image and command (DRY-154)

`container.mts` builds `daemon/src/container/`, starts containers with the argv
`runContainerArgv` returns, and tries to get out; then runs Claude Code in one
against a stand-in model, and installs, typechecks and builds Drydock in another.
Run it when touching that folder. Rig in the file's header: Docker, and about two
minutes. No daemon and no credentials.

It shows its own discrimination: each flag is taken out of the argv in turn and
its check has to fail. 56 passed with the change; there is no earlier code to
run it against.

## What a session gets of the daemon's environment (DRY-147)

`session-env.mts` gives a daemon a marker value for every secret it accepts, and
two it doesn't, mostly through a `.env`. A `claude` and a `shell` session then
look for them in their own environment, and a third starts a daemon with nothing
stripped. Run it when touching `daemon/src/supervisor/session-env.ts` or
`ptyEnv`. Rig in the file's header: no browser, no database, no real `claude`,
under a minute. Not in `ci.mts` yet; the list itself is unit-tested there
(`daemon/test/session-env.test.ts`).

9 passed with the change; 7 fail with `DAEMON_ROOT` at 5b3fb39.
