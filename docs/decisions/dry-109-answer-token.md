# A token that can only answer (DRY-109)

`ddanswer_…`, issued by `scripts/access-token.mts --audience answer`. Made for
Switchyard's server (SWY-630). It has one request:

```
POST /api/sessions/:id/permission
{ "requestId": "…", "decision": "allow" | "deny", "reason": "optional",
  "answeredBy": { "id": "…", "name": "…" } }
```

Checked in this order, all of it after the body has arrived:

| case | answer |
|---|---|
| token revoked, expired, malformed, or in the URL | 401 |
| any other route or socket | 403 |
| no such session, no ticket, a workspace's zsh, or (with accounts) not shared | 404, one wording for all |
| body over 16 KiB | 413 |
| `always` at all, an unknown field, or a bad one | 400 naming it |
| gate answered, timed out or never there | 409 `{"ok":false}` |
| waiting, but the run is not unattended | 403 saying so |
| answered | 200 `{"ok":true}` |

Limits: reason 1,000 characters, person id 128, name 64. No control characters in
any of them, line breaks included.

## What a stolen one can do

Approve or deny any gate waiting on an eligible run on this host, under any name.
It cannot choose the command, start a run, see one, or approve anything ahead of
time. It does need a request id, which it cannot look up itself; assume whoever
stole it has the read token too. That is still real power over the host.

## What was decided

- **Never both powers in one token.** A record holds one audience, and a mismatch
  between the prefix and the record is refused.
- **Unattended runs only**, as of the moment of the answer. Somebody who took a run
  over is sitting in front of it.
- **Shared runs only, where there are accounts.** Private is the default and is
  fixed at spawn, so there most runs are answered in Drydock. Production is
  `single`, where this changes nothing.
- **Switchyard's word for who answered.** The log line says the person is as named
  by the consumer. Who among a project's members may answer is Switchyard's policy.
- **No route for reading the command.** The read token already carries a waiting
  gate's whole input (DRY-106, "Everything"), so the planned one was dropped.

## Traps

1. **Nothing may be checked before the body and trusted after it.** A caller can
   hold a body half-sent while its token is revoked or the run is taken over.
   `answer` in `answers.ts` is synchronous for that reason; do not add an `await`.
2. **The hook turns a missing reason into "Approved in Drydock"**, which would be
   untrue. A reason is always passed, and a blank one counts as missing.
3. **An oversized body is read to its end.** Stopping early resets the connection,
   and the caller sees a network error instead of the 413.
4. **`refusals.note` takes the daemon's own words.** The 400 quotes an unknown
   field's name back to the caller; the log does not.
5. **A killed run answers 404, not 409**, because it leaves the registry at once.

## Verify

`scripts/verify/answer-token.mts`; rig and broken copies in the README there.
