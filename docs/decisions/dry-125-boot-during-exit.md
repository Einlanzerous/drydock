# A boot that meets a supervisor on its way out (DRY-125)

A supervisor writes `<id>.exit.json`, sends Exit, and 250 ms later unlinks its
socket and exits. A daemon booting in that gap dials a socket that closes on it:
`write EPIPE`, `read ECONNRESET` or a clean close mid-handshake. `reclaim` logged
it and skipped the session, so the ending waited for the next boot to get its
handoff, comment, history entry and `done`.

A dropped handshake **with a readable exit record** now takes the ordinary
ended-while-down path.

| the handshake | exit record | what happens |
|---|---|---|
| connection dropped | yes | written down, files removed |
| connection dropped | no | left alone, files and all |
| answered badly: protocol, bad frame, stall | either | left alone, files and all |
| nothing listening | either | as before |

- **The record is the proof the child ended.** It is written from the PTY's own
  exit event, before the socket goes, so any drop the ending causes finds it.
- **A drop alone proves nothing.** A live supervisor drops a client on a socket
  error or a backlog, and forgetting its files strands a running agent. So
  there is no "vanished" verdict from a drop: if the supervisor really was killed,
  the next boot finds nothing listening and cleans up.
- **`forget()` inside the 250 ms is safe.** The supervisor's only writes left are
  to its already-open log, and its unlink of the socket tolerates a missing file.

## Two things found on the way

- A run that ended while the daemon was down left `<id>.tools` behind: the comment
  lands after the files are removed, and saving that it had (DRY-107) wrote the
  file again. `reclaim` now uses `session.forgetFiles()`, which stops later writes.
- A boot handshake that dropped after Hello started a reconnect on the discarded
  link, which could leave a second client on a live supervisor, buffering output
  nobody reads. `recover` now stops once the link is disposed.

## Known limits

- A live supervisor that drops the boot handshake is still not adopted until the
  next boot.
- A drop with no readable record (the supervisor killed just then, or a record it
  could not write) leaves the files for the next boot.

## Verify

`scripts/verify/boot-during-exit.mts`; see the README there.
