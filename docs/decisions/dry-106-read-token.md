# A token that can only watch (DRY-106)

`ddread_…`, issued to a named consumer by `scripts/access-token.mts`. It watches
sessions that have a ticket and can do nothing else. Made for Switchyard's server
(SWY-627), so that a relay does not hold a credential that can start commands.

| request | a reader gets |
|---|---|
| `GET /api/sessions` | ticketed sessions, as `ReaderSessionInfo` |
| `GET /api/events` | gates, tool calls and exits of those sessions |
| `GET /api/sessions/:id/transcript`, `/tools` | what the owner gets |
| socket `/api/sessions/:id/attach` | what the owner gets, plus `size`; frames sent are dropped |
| anything else | 403, or 404 for a session it may not know about |

`/healthz`, `/readyz`, `GET /api/auth/info` and `OPTIONS` answer it as they answer
anyone. A token that is revoked, expired, malformed or in a URL is a 401.

## What was decided

- **Not a user.** `resolve` in `reader.ts` runs before every route and before the
  auth-off check, and a request that carries an access token never reaches the
  main chain. That is what refuses tomorrow's route without a second list.
- **Watchable means "has a ticket, and is not a workspace's zsh"**, whoever owns
  it and whether or not it is private. Who may see a project is checked by the
  token's holder; this daemon cannot.
- **The full gate input goes to a reader** (ruled "Everything"), so whole files in
  a `Write` gate reach every relay. `activity` and a tool row's `target` are
  untrimmed too. The holder redacts (SWY-627).
- **With auth off it still limits its holder, and protects nothing.** Anyone who
  can reach the port can send no token instead. The log says so.
- **Hashes in a 0600 file per port**, re-read when it changes. No database, no
  restart to revoke. An unreadable file refuses every token.
- **Killed runs still vanish from the list at once**, so `stopped` arrives only on
  `session-exit`. A run missing from the list has ended.

## For whoever consumes it

- Header only: `Authorization: Bearer ddread_…`, on the socket as well.
- On every `replay`, clear the terminal, set it to that frame's `cols` and `rows`,
  then write the data. That is what avoids doubled output after a reconnect.
  Follow `size` after that.
- Replace the gate list on `gate-snapshot`. Read `/tools` after (re)connecting.
- Close codes: `4401` the token is gone, stop. `1013` you fell more than 4 MiB
  behind, reconnect. `1009` you sent something over 4 KiB. An event stream has no
  codes: it ends, and the next request's status says why.
- One burst over 4 MiB counts as falling behind however fast you read, so several
  multi-megabyte `Write` gates raised together end the stream. The snapshot on
  reconnect is exempt and has them all.

## Traps

1. **`identify` returns the owner without looking when auth is off.** Any access
   token that got that far, a revoked one included, would be the owner. The same
   goes for a badly formed header, so the prefix is matched anywhere in it.
2. **`ownedBy` is true of everyone in `off` and `single`.** Never ask it about a
   reader. Production is `single`.
3. **`gate-resolved` goes to every user's stream on purpose.** A reader gets only
   the ones its stream was told about, or it would learn unticketed ids.
4. **The replay does not count toward the backlog.** A full ring of escape bytes is
   six times its size as JSON; counting it closes every attach, forever.
5. **An expiry changes nothing on disk**, so the sweep looks at the clock as well
   as the file.
6. **`ddanswer_` was reserved here before DRY-109 used it.** A daemon without that
   ticket must refuse those tokens, not take them for the owner. A third kind needs
   the same.
7. **It is not a boundary against the host user.** Agents run as that user and can
   edit the file, as they can already read the signing key beside it.

8. **The script has to load the daemon's `.env` itself** (DRY-144). The file is per
   port and `config.ts` reads only the real environment, so in production the
   script used the dev port's file: an issued token was refused and a revoked one
   went on working. `daemon/test/access-token-script.test.ts` holds it.

## Verify

`scripts/verify/read-token.mts` and `read-token-note.mts`; rigs in the README there.
