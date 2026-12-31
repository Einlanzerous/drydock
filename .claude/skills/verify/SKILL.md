---
name: verify
description: Use after changing daemon/src or shell/src in Drydock, and before claiming a fix works or opening a PR that touches them. Stands up a throwaway second daemon (spare port, own sessions dir, prod env stripped) plus Vite, drives the UI with headless Playwright, and cleans up the detached supervisors. Required whenever the tester is itself a Drydock-spawned agent. Never restart :4317 or :4318.
---

# Verifying Drydock changes at the surface

The surface is the browser UI (Vue shell + xterm) backed by the daemon's
HTTP/WS API. Never restart the live dev daemon (:4317) or prod (:4318) — they
own live PTYs. Stand up a throwaway pair instead:

```sh
# 0. A fresh worktree needs its own node_modules + node-pty build: `bun install` at its root.
#    Then one unique scratch dir for the sessions dir and state file; the cleanup below greps for it.
export VERIFY_DIR=$(mktemp -d /tmp/drydock-verify.XXXXXX)
export DRYDOCK_SESSIONS_DIR=$VERIFY_DIR/sessions/
echo "teardown needs: export DRYDOCK_SESSIONS_DIR=$DRYDOCK_SESSIONS_DIR"   # a later shell will not have it
# 1. Throwaway daemon. Real env beats .env (a fresh worktree has no .env).
# DRYDOCK_ALLOWED_ORIGINS names the shell below: with sign-in off the daemon
# refuses a page on any port but 5320 and 5321 (DRY-145).
cd daemon && DRYDOCK_PORT=4399 DRYDOCK_HOST=127.0.0.1 DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5399 \
  node --import tsx src/index.ts &

# 2. Dev shell on a spare port. VITE_DAEMON_URL is REQUIRED — it's baked in at
#    vite server start and is the only override that survives (see below).
VITE_DAEMON_URL=http://127.0.0.1:4399 bunx vite --port 5399 --strictPort &   # run from shell/

curl -s localhost:4399/healthz         # {status:"ok", ok:true, sessions:N} → ready
```

**A build from before DRY-114 also needs a private `TMPDIR`.** It writes the
hook settings files that agents start with into the system temp folder, under
names prod and dev share, so a throwaway changes the hooks their new agents get.
If `daemon/src/hooks.ts` still says `os.tmpdir()` (an older branch, a baseline
checkout, a `DAEMON_ROOT`), `mkdir $VERIFY_DIR/tmp` and start that daemon with
`TMPDIR=$VERIFY_DIR/tmp`. Never delete or edit the shared files: live agents
were started from them.

The sessions dir is per-port on purpose: a throwaway daemon sharing the dev
daemon's would adopt its live agents and reparent them to a process you are
about to Ctrl-C. Step 0 above sets a unique `DRYDOCK_SESSIONS_DIR` for yours.

### When you are a Drydock-spawned agent: strip the inherited env

Since DRY-147 a session no longer gets its daemon's settings, only
`DRYDOCK_DAEMON_URL`, `DRYDOCK_SESSION_ID` and `DRYDOCK_SESSION_KEY`. A session
keeps the environment it started with, though, so one from an older daemon still
has them all; `env | grep -o '^DRYDOCK_[A-Z_0-9]*'` prints the names and tells you
which you are in. The sweep below is harmless either way, so just run it.

In an older session "real env wins" bites: a "throwaway" started from inside one
runs with the **prod**
`DRYDOCK_DATABASE_URL`, `DRYDOCK_AUTH_PASSWORD` and tracker token, and a fresh
worktree having no `.env` says nothing about it. The tell is `/healthz`
answering `store.kind: "postgres"` when you passed a state file, or an anonymous
request 401ing. Strip them all (the set is not fixed) rather than overriding one
at a time:

```sh
env $(env | grep -o '^DRYDOCK_[A-Z_0-9]*' | sed 's/^/-u /' | tr '\n' ' ') \
  DRYDOCK_PORT=4399 DRYDOCK_HOST=127.0.0.1 DRYDOCK_TRACKER=fixture \
  DRYDOCK_ALLOWED_ORIGINS=http://127.0.0.1:5399 \
  DRYDOCK_SESSIONS_DIR=${VERIFY_DIR:?run step 0 first}/sessions/ DRYDOCK_STATE_FILE=$VERIFY_DIR/s.json \
  TMPDIR=$(mkdir -p $VERIFY_DIR/tmp && echo $VERIFY_DIR/tmp) \
  node --import tsx src/index.ts
```

## Driving the UI with Playwright

Install the library into a scratch dir (`npm i playwright`; if the launch
errors with "Executable doesn't exist", run `npx playwright install chromium`).
⚠️ Do NOT rely on `page.addInitScript` to set `window.__DRYDOCK__` — dev serves
`public/config.js`, which loads after any init script and resets it to `{}`,
silently pointing the page at the default :4317 — the LIVE daemon. The
`VITE_DAEMON_URL` on the vite command above is the override that works. Before
driving anything, spawn one session and confirm it landed on :4399.

```js
import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto("http://127.0.0.1:5399");
await page.waitForSelector(".topbar");
```

Useful handles:

- Spawning, all of it, goes through the palette since DRY-82 — the header's
  `+ claude` and `+ workspace` buttons are gone and `button.new` is the only
  spawn control left. Open it, filter to the row you want, click it:
  `button.new` → `page.fill(".palette .search input", "workspace")` →
  `.palette .row.pinrow`. The three pinned rows are `shell`, `claude` and
  `workspace`; `scripts/verify/prefill.mts` does exactly this if you want it
  written out.
- A live terminal exists once `.xterm-helper-textarea` appears; keyboard focus
  is in a terminal iff `document.activeElement` is that textarea. In a
  workspace, agent vs shell pane = `ae.closest(".agent")` / `ae.closest(".shell")`.
- Ground-truth session state from the daemon, not the DOM:
  `GET :4399/api/sessions`; kill with `POST /api/sessions/<id>/kill`.
- The 3s reconcile poll removes windows for dead sessions — wait ~3.5s after a
  kill before asserting on the DOM.
- The palette's `claude` row spawns a REAL `claude` CLI (takes a couple seconds
  to draw; may show its trust prompt depending on cwd). Fine for focus/window
  assertions; kill all sessions between scenarios. To assert on what a spawn
  ASKED for rather than on what it started, intercept it instead —
  `page.route("**/api/sessions", …)` answering POSTs with a session-shaped 201,
  as `desk-chrome.mts` does.

## Before/after comparison

Shell-only diffs hot-reload under Vite, so you can demonstrate the bug on the
unpatched tree without touching the daemon: `git stash && node test.mjs && git
stash pop` and diff the script's output.

## Teardown

Kill all sessions via the API, then stop the throwaway daemon and Vite. Leave
:4317/:4318 alone. Ctrl-C leaves the **detached supervisors** behind, so
cleaning up is a real step.

Supervisors first, then the sessions directory: `rm -rf` on a sessions dir with
live supervisors deletes the only handle anything has on them (the tell is a
supervisor whose log fd reads `(deleted)`). Both filters are load-bearing and
neither works alone. `pkill -f supervisor/main` matches the shell running it and
kills your own session. An exe-only loop is not enough either: every supervisor
on the host is the same `node` binary, so it kills live agents belonging to
daemons you are not testing, including the one holding your terminal. The
throwaway `DRYDOCK_SESSIONS_DIR` is unique to your daemon and is in every
supervisor's argv (a new shell does not carry step 0's export: re-export it,
or the loop below refuses to run); the exe test excludes the shell running the loop (whose own
command line contains both literals).

```sh
# Fails closed: an unset or foreign value must kill nothing (grep -F "" matches every supervisor).
case "$DRYDOCK_SESSIONS_DIR" in
  /tmp/drydock-verify.*/sessions/)
    for p in $(pgrep -f "supervisor/main"); do
      case "$(readlink /proc/$p/exe)" in *node*)
        tr '\0' ' ' < /proc/$p/cmdline | grep -qF "$DRYDOCK_SESSIONS_DIR" && kill -9 "$p";;
      esac
    done;;
  *) echo "DRYDOCK_SESSIONS_DIR is unset or not a step-0 dir; export the value step 0 set. Nothing killed." >&2;;
esac
```

The throwaway **daemon** needs exe AND cwd, because `pgrep -f "src/index.ts"`
also matches the cleanup's own shell, and other agents' worktrees run daemons
too:

```sh
for p in $(pgrep -f "src/index.ts"); do
  case "$(readlink /proc/$p/exe)" in *node*)
    case "$(readlink /proc/$p/cwd)" in *<your-worktree>*) kill "$p";; esac;;
  esac
done
```

Smoke checks against the throwaway: `curl -s localhost:4399/healthz` (status, ok,
sessions, faults), `/api/sessions` (list; POST spawns), `/api/tracker/info`
(active provider).

## Gotchas

- After `bun pull`/branch switch, a failing `vue-tsc` on missing modules
  usually means stale node_modules — `bun install` at the repo root (its
  postinstall rebuilds node-pty under real node-gyp).
- Typecheck/build is `bun run build` in `shell/` (`vue-tsc -b && vite build`)
  — necessary, never sufficient: drive the UI for behavior claims.
