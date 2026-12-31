# DRY-130: wrong passwords sent side by side are checked at a bounded rate

## What was wrong

`POST /api/auth/login` ran at most four checks at once and delayed the answer to
a wrong one by up to 1.5s. The slot was free again before the delay started, and
a sender needs no answer to have had a guess. The rate was the speed of scrypt:
1,000 to 2,650 passwords checked in 30s, and the same flood kept the four slots
full, so the right password got a 429 most of the time.

## What bounds it now

A check needs a turn (`daemon/src/auth/guess-gate.ts`). Four can be saved up and
one comes back each second, so at most `4 + seconds` passwords are checked: 34
in 30s, whatever is sent. That is for everybody without a device token (below)
together; each account whose token is presented has the same again. A right password and a database outage give the turn
back. The answer delay stays as it was.

Holding the slot through the delay, which the ticket suggests, bounds the rate
and shuts the owner out: a flood takes every slot the moment it is free. So who
goes next is chosen, not raced for.

## Who gets the next turn

1. **A browser that has signed in before** waits at a gate of its account's own,
   with the same rate. Signing in, and `/api/auth/me`, hand the shell a `device`
   token; it keeps it past sign-out and sends it with the password. It is signed
   like a session token, has its own audience (it opens nothing), is good for one
   account only, lasts a year, and dies with a password change.
2. **Everybody else** waits in a queue per source address, served one each in
   turn. Four may wait per address, 64 addresses at once, none longer than 10s
   (the shell gives up at 15). IPv6 addresses in one /64 share a queue, except
   unique-local ones, since a tailnet is all one /64.

## What the right password can count on, while a flood runs

| Who | Time |
|---|---|
| a browser that has signed in before, from anywhere | under 1s |
| a new browser at an address the flood isn't using | about 2s against one flooding address; up to one more second per further one, and refused past about nine |
| **a new browser at the flood's own address** | **not promised** |

The last row is the limit of this design. Behind a proxy (DRY-70's public name)
everybody has one address, and a first sign-in is then one request among
thousands. Nothing the daemon can trust tells them apart: a forwarding header is
whatever the sender typed. Ways in: a browser that has signed in before, the
tailnet or LAN address, or stopping the flood at the front door (Access, which
the internet has to get past first).

## Rejected

- **A lockout**, for DRY-27's reason: anybody could lock the owner out.
- **Trusting `X-Forwarded-For` / `CF-Connecting-IP`.** Only worth anything when
  the daemon knows which socket address is its proxy, which is configuration
  DRY-70 has not settled.
- **Per-address limits with no shared one.** More addresses, more guesses.

## Also

- Guesses at your own current password through `PUT /api/users/:id/password` have
  the same limit, at a gate per account (DRY-148). It needs a signed-in session,
  so this is about a stolen one. Requests queue by session and address together:
  the owner gets in from another address or after signing in again, but not on the
  thief's own session at the thief's own address.
- A sign-in with no password (or, with accounts, no name) is answered before it
  queues, counts as no failure, and is logged at most once a minute (DRY-148).
- The "too many at once" line is logged at most once a minute. A flood used to
  write one per request and rotate everything else out of the log.
- Gates live in memory. A restart starts them full.

Knobs: `DRYDOCK_LOGIN_BURST`, `DRYDOCK_LOGIN_INTERVAL_MS`,
`DRYDOCK_LOGIN_MAX_WAIT_MS`. Harness: `scripts/verify/login-rate.mts`.
