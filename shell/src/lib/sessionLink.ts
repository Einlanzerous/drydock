// The address of one session: `<shell URL>#session=<id>` (DRY-108).
//
// A FRAGMENT, on purpose. It never reaches the server, so the static nginx image
// serves it under any path or origin with no rule of its own, and no proxy logs
// it. Opening it in a tab that is already on the shell is a same-document
// navigation (`hashchange`), so the desk is not reloaded to honour it.
//
// The id is the only thing in it and it is untrusted: callers compare it with
// the daemon's session list and do nothing else with it.
//
// The daemon writes this form too (`sessionUrl` in daemon/src/runs.ts).

/** The id in the address bar, or null when this isn't a session link. */
export function sessionLinkId(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get("session");
}

/**
 * Take the link out of the address bar once it has been answered, so a reload is
 * an ordinary reload and opening the same link again is a change the tab sees.
 */
export function dropSessionLink(): void {
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname + window.location.search,
  );
}
