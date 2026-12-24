// The body of `GET /api/sessions/:id/transcript` (DRY-63), in a file of its own
// since DRY-106 gave it a second caller: a signed-in user and a read token must
// get the same answer about the same run, caps and honesty included.
import type { PtySession } from "./session.js";

/**
 * What a single read of somebody's files or output may cost this daemon.
 *
 * One number, two routes, because they are the same promise: the daemon holds
 * a PTY and a browser asked it for a page of text. `/file` refuses above it
 * (413 — go read the file another way), `/transcript` truncates to it (there is
 * no other way). Deliberately NOT tied to DRYDOCK_SCROLLBACK_BYTES: raising the
 * ring is a decision about how much history a reattach gets, and it must not
 * silently become a decision about how large an HTTP response can be.
 */
export const READ_CAP_BYTES = 1_048_576;
/**
 * How far past a truncation point `/transcript` will look for a line break.
 *
 * A bound, not a tuning knob. Snapping to the next newline is what stops a
 * consumer being handed half a JSON record, but the search has to give up
 * somewhere: output that is one enormous line keeps its newline at the very
 * end, and an unbounded search would throw away everything the cap kept in
 * order to return the last few bytes. 64 KiB is far past any line a terminal
 * produces and far short of the megabyte being protected.
 */
const LINE_SNAP_BYTES = 65_536;

export interface TranscriptBody {
  id: string;
  text: string;
  bytes: number;
  truncated: boolean;
  complete: boolean;
}

export function transcriptBody(session: PtySession): TranscriptBody {
  // ANSI-stripped, like the handoff document's transcript section — but
  // here the legibility being bought is a machine's. A consumer greps these
  // lines for a JSON object, and a cursor move or a colour code landing
  // inside one makes it unparseable. `transcript()` also folds CR to LF,
  // which cannot corrupt a record: the CLI's own encoder escapes any
  // carriage return in the content as `\r`, so the only ones in the byte
  // stream are the pty's ONLCR, between records.
  const full = Buffer.from(session.transcript(), "utf8");
  // Keep the TAIL, and say which. `/file` answers 413 above its cap because
  // its caller can go read the file another way; nobody can read this
  // another way, so refusing the long runs the route exists for would be
  // protecting the wrong half. The tail is also the half worth keeping —
  // the result event is emitted when the run ENDS, which makes it the
  // payload most likely to survive this cap and the ring above it.
  const truncated = full.byteLength > READ_CAP_BYTES;
  let from = truncated ? full.byteLength - READ_CAP_BYTES : 0;
  if (truncated) {
    // Cut at a line boundary rather than mid-byte. Two things go wrong
    // otherwise, and only one of them is visible: an arbitrary offset can
    // land inside a UTF-8 sequence (one replacement character, cosmetic),
    // and it can hand the consumer half a JSON object, which parses as
    // nothing while looking like a record. `\n` cannot occur inside a
    // multi-byte character, so a newline boundary settles both at once.
    //
    // But snap only within a WINDOW, which is the half that is not
    // obvious. Scanning forward to the next newline unconditionally is
    // correct while lines are short and catastrophic when they are not: a
    // run whose whole output is one long line — `--output-format json`
    // emits a single object for the entire session — has its next newline
    // at the very END, so an unbounded snap discards the megabyte it just
    // decided to keep and returns the last few characters. Past the window
    // there is no whole line to be had at any price, and half a line of
    // real bytes beats none.
    const nl = full.indexOf(0x0a, from);
    if (nl !== -1 && nl - from <= LINE_SNAP_BYTES) {
      from = nl + 1;
    } else {
      // Then at least land on a character: step off any UTF-8 continuation
      // byte, at most three times. Cosmetic on its own — one replacement
      // character — but it is what keeps the claim above honest for the
      // case that does not get a line boundary.
      while (from < full.byteLength && (full[from] & 0xc0) === 0x80) from++;
    }
  }
  const text = full.subarray(from).toString("utf8");
  return {
    id: session.id,
    text,
    // Of what is RETURNED, not of what was captured: a length that
    // disagreed with its own payload would be worse than no length.
    bytes: Buffer.byteLength(text, "utf8"),
    // Exactly one thing: this RESPONSE hit the cap above. It is not, and
    // cannot be, the answer to "did I get the whole run" — at default
    // config `CONFIG.scrollbackBytes` equals the cap and the ring trims
    // BELOW it (stripping escapes shrinks the buffer further), so the loss
    // that actually happens on a long run is invisible here and this field
    // is `false` throughout. A route for machines that answered "nothing
    // was dropped" while megabytes had been is the one way this can
    // mislead, and it read that way until review caught it.
    truncated,
    // So the honest answer rides beside it. `complete: true` is a
    // guarantee — every byte the session printed is in `text`; `false`
    // means something is or may be missing, whether to the cap here, to
    // the ring, or to a reattach this daemon could not see behind (see
    // `everythingSeen` in session.ts). Pessimistic by construction, which
    // is the safe direction: a consumer may trust `true` and must
    // re-derive nothing when it is `false`.
    complete: session.transcriptComplete && !truncated,
  };
}
