// How much a reader may leave unread before the daemon lets go of it (DRY-106).

/**
 * One relay can serve many viewers over one slow link, and everything it has not
 * read yet sits in THIS process, which holds every session's terminal. 4 MiB is
 * several times the default scrollback ring, so a reader that hits it is not
 * going to catch up: it is better off reconnecting and taking a fresh replay.
 */
export const BACKLOG_LIMIT_BYTES = 4 * 1024 * 1024;

/**
 * Watches one connection's unsent bytes, not counting its catch-up frame.
 *
 * The exemption matters. A full ring of escape bytes is several MiB as JSON
 * (one byte becomes six characters), so counting it would close every attach to
 * a busy session, and the reader would reconnect into the same close forever.
 */
export class Backlog {
  private catchUp = 0;

  /** Call once, right after the catch-up has been handed to the socket. */
  startAt(queued: number): void {
    this.catchUp = queued;
  }

  /** Is `queued` too much? The exemption shrinks as the catch-up drains. */
  exceeded(queued: number): boolean {
    this.catchUp = Math.min(this.catchUp, queued);
    return queued - this.catchUp > BACKLOG_LIMIT_BYTES;
  }
}
