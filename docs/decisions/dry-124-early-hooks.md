# DRY-124: hooks that arrive before their session is registered

The supervisor starts the agent before the daemon has finished attaching, and
`manager.get` only knows the session after that. A hook fired in between got 404
from the gate routes (curl exits 0, so no retry: no gate, no record) and was
dropped in silence by `activity`, `stop` and `sessionstart`, the last of which
lost the ticket context. About 1 to 4 spawns in 100 with a stand-in CLI.

The hook routes now use `manager.whenRegistered`, which waits out the spawn of
that id and no other. Nothing is registered or listed any earlier than before,
and the session key is checked after the wait, as it always was.

Traps:

1. **The wait has no timer of its own.** It ends when the spawn does, and the
   spawn has deadlines (the supervisor's bind, then its handshake). A new await
   in `PtySession.spawn` without one would hang hooks with it.
2. **Read the body before waiting.** A request whose client leaves during the
   wait cannot be read afterwards, and its call goes unrecorded.
3. **A wait moves the gate after events that used to follow it.** The hook may
   have gone (`res.on("close")` has already fired), or the agent may have exited
   (no exit is left to resolve the gate). `askUntilClosed` covers both.
4. **Only the hook routes wait.** The browser and the read and answer tokens
   learn an id from the list, which the session is not in yet.
5. **A released hook races the history insert.** `started` is fire-and-forget
   and the two writes use different pool connections, so the agent-id update
   could match no row, and is only tried once. The recorder chains it on the
   insert (found in review).
