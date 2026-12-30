# DRY-145: with no sign-in, check where a browser request comes from

With auth off, a page from any site, or one under a rebound DNS name, could
spawn, list and type into sessions (reproduced in Firefox 153 and Chromium 151).
The decision is the approved plan on DRY-145; `daemon/src/browser-check.ts` is
the rule.

## Decisions

- **Only with sign-in off.** With a password another site has no token. Hook
  routes are the exception: they refuse `Origin` or `Sec-Fetch-Site` in every
  mode, since no hook sends either.
- **The daemon keeps listening on all interfaces.** The check is about browsers;
  moving to loopback would break LAN, tailnet and container access.
- **5320 and 5321 on the daemon's own name, not any port.** Any port would let
  every web app on the machine drive Drydock.
- **`<hostname>.<anything>.ts.net` is trusted** unless the daemon is loopback
  only. It rests on only Tailscale publishing `ts.net` records.
- **A loopback-only daemon trusts none of the machine's names.** Otherwise a
  local network could answer for the hostname, serve a page under it, then point
  it at `127.0.0.1` and pass both checks.
- **Not "`Origin` equals `Host`".** Shell and daemon use different ports, and a
  rebound page passes an equality test.
- **A refused preflight gets 204 with the origin echoed**, so the shell can read
  the 403 and print its sentence. No body is read and no route runs.
- **A request holding a live access token is not checked**, on the routes that
  need none either: a token caller behaves as before under any `Host`.

## Traps

- **A harness or rig with its shell on any other port now needs
  `DRYDOCK_ALLOWED_ORIGINS`** on a daemon with no password. Without it the page
  is refused, which looks like the daemon being down.
- **Chromium blocks a page answered by Playwright from reaching the local
  network**, so an attack test passes on any daemon unless
  `LocalNetworkAccessChecks` is off. `browser-origin-ui.mts` does that for the
  attacks only.
- **Node's client fills in an empty or missing `Host`**, so those two cases are
  written to the socket by hand.

## Still open

- Programs that aren't browsers can still run commands on a daemon with no
  password that they can reach.
- A network that answers your DNS can use any name the daemon trusts, the
  machine's own included unless it listens on loopback only.
