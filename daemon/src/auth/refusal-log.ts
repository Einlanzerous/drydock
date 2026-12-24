// The log lines for refused access tokens (DRY-106), limited so that whoever is
// being refused does not get to choose the size of the log.
import { log } from "../log.js";
import { mentionsAccessToken } from "./access-token-file.js";
import type { TokenHolder } from "./access-tokens.js";

const EVERY_MS = 60 * 1000;
/** Bounds the limiter's memory; the paths in it are chosen by the caller. */
const MAX_KEYS = 500;

export class RefusalLog {
  private readonly last = new Map<string, number>();

  /**
   * One line per token, path and reason per minute. Tokens that name nobody
   * share one key: whoever is guessing picks the paths.
   *
   * `why` must be the daemon's own words, never text from the request.
   */
  note(
    holder: TokenHolder | null,
    method: string | undefined,
    pathname: string,
    status: number,
    why?: string,
  ): void {
    const now = Date.now();
    const key = holder ? `${holder.hash} ${method} ${pathname} ${why ?? ""}` : "bad";
    if (now - (this.last.get(key) ?? -Infinity) < EVERY_MS) return;
    if (this.last.size >= MAX_KEYS) {
      for (const [k, at] of this.last) {
        if (now - at >= EVERY_MS) this.last.delete(k);
      }
      if (this.last.size >= MAX_KEYS) return;
    }
    this.last.set(key, now);
    log.warn("access token refused", {
      consumer: holder?.consumer,
      audience: holder?.audience,
      method,
      // Somebody will paste one into the path sooner or later.
      path: mentionsAccessToken(pathname) ? "(contains a token)" : pathname.slice(0, 200),
      status,
      why,
    });
  }
}
