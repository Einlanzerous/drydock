# A link to one session is a look, not an arrangement (DRY-108)

`<shell URL>#session=<id>` opens the shell on that session. The id is
percent-encoded and is the only thing in it. `shell/src/lib/sessionLink.ts` reads
the form; `sessionUrl` in `daemon/src/runs.ts` writes it into the run-end
comment. Switchyard builds the same links (SWY-629), so changing the form breaks
links already sitting in ticket comments.

## Decisions

| question | answer |
|---|---|
| query or fragment | Fragment. It never reaches nginx or a proxy log, needs no server rule under any path or origin, and in an open tab is a `hashchange` rather than a reload |
| how the session comes into view | A view over the desk, never a change to it |
| exited but still listed | Shown. The run-end comment links to exactly such a run, and its scrollback is the point. "Ended" means no longer listed |
| gone, or not yours | One sentence, no id. No history lookup to tell them apart |
| gated autonomous run with no window on screen | The rail's panel on that run, as a card click would: it has the deny reason and "always allow" that a pane's prompt lacks |
| when the fragment is removed | When it is answered, not when it is read, so it survives the sign-in step and a daemon that is down |

## The traps

1. **Every obvious way of showing a session writes the shared desk.** `restore`
   latches `arranged`, `bringFront` changes `z`, `add` creates a window, and the
   deep watcher pushes each of them to every other device (DRY-101). The view
   writes nothing to `wm`: it overrides one frame's rect, or renders a window that
   is not in `wm.windows`. A click inside it must not raise the window either
   (`focusWindow` returns early), or typing into a linked session saves a new
   z-order. Keyboard ownership is `activeId`, not `wm.focusedId`.
2. **One session, one pane.** A second pane for a window already on the desk would
   have two xterms resizing one PTY against each other. The view reuses the desk's
   own keyed frame.
3. **Ask for a fresh list on `hashchange`.** Answering from the last poll calls a
   run spawned two seconds ago gone, and consumes the link doing so.
4. **Listen for `hashchange` only after the desk is hydrated.** A `refresh` before
   that reconciles against an empty window list and rebuilds the desk at cascade
   positions.
5. **The sweep must see the link before the view exists.** `sweepFinished` runs
   ahead of `openSessionLink` in the same refresh, so it exempts the pending id as
   well as the open one (DRY-60).
6. **A desk check passes against a shell with no links.** Opening nothing changes
   nothing. `session-link.mts` needs both baselines: the unpatched shell for the
   behaviour, and a mutation that brings the session into view the obvious way for
   the desk (README).

## Found here, fixed in DRY-116

Creating an account whose name already existed made the daemon treat the whole
accounts store as unreachable for a while: the unique-constraint error went
through the outage cooldown, and other logins were refused meanwhile.
