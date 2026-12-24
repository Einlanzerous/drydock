// Which access tokens this daemon honours right now (DRY-106).
//
// NOT part of `Auth`, and that is the point: `Auth.identify` answers "which
// person is this", and answers "the owner" without looking when auth is off. An
// access token is not a person, so it is resolved before that question is asked.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { CONFIG } from "../config.js";
import { log } from "../log.js";
import { expandHome } from "../repos.js";
import {
  expired,
  hashToken,
  READ_PREFIX,
  readTokenFile,
  type AccessTokenRecord,
} from "./access-token-file.js";

/** Somebody who may watch ticketed sessions, and nothing else. Has no user id. */
export interface Reader {
  /** The name the token was issued under. */
  consumer: string;
  /** Identifies the TOKEN, so revoking one never touches another. Never logged. */
  hash: string;
}

export class AccessTokens {
  private readonly file = expandHome(CONFIG.auth.accessTokensFile);
  private tokens: AccessTokenRecord[] = [];
  /** What the file looked like when `tokens` was read from it. */
  private seen = "missing";
  /** The last read failed. Tried again on every look, but logged once per change. */
  private broken = false;

  /**
   * Pick up an issue or a revoke made since the last look.
   *
   * A stat per call rather than a watch: this runs on a reader's requests and
   * on a timer while one is connected, and a watch that quietly dies is a
   * revocation that quietly does not happen.
   */
  refresh(): void {
    // Stat BEFORE read, so a write landing between the two is read again next
    // time. The other order would file old contents under the new stamp, and a
    // revoked token would then work until something else changed the file.
    const now = this.stamp();
    const changed = now !== this.seen;
    if (!changed && !this.broken) return;
    this.seen = now;
    try {
      this.tokens = readTokenFile(this.file);
      this.broken = false;
    } catch (err) {
      const reported = this.broken && !changed;
      this.broken = true;
      // Refuse them all rather than keep the last good list: the change nobody
      // can read may well be a revocation. Watching is the only thing lost.
      this.tokens = [];
      if (reported) return;
      log.warn("access-token file is unreadable — refusing every access token", {
        file: this.file,
        err: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const names = this.names();
    log.info("access tokens loaded", { file: this.file, read: names.join(",") || "(none)" });
    if (names.length > 0 && !CONFIG.auth.enabled) {
      log.warn(
        "read tokens exist but auth is off — they limit their holder and protect nothing: a request with no token can still do anything",
        { fix: "set DRYDOCK_AUTH_PASSWORD" },
      );
    }
  }

  private stamp(): string {
    try {
      const st = fs.statSync(this.file);
      // ctime as well, so a chmod that makes the file readable counts.
      return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? "missing" : `error:${code}`;
    }
  }

  /** The reader this token names, or null for any reason it does not work. */
  reader(token: string): Reader | null {
    if (!token.startsWith(READ_PREFIX)) return null;
    this.refresh();
    const hash = hashToken(token);
    const presented = Buffer.from(hash, "hex");
    let found: AccessTokenRecord | undefined;
    // No early exit: how long this takes must not say which entry matched.
    for (const record of this.live()) {
      if (crypto.timingSafeEqual(presented, Buffer.from(record.sha256, "hex"))) found = record;
    }
    return found ? { consumer: found.name, hash } : null;
  }

  /** Is a reader who already got in still welcome? Call `refresh()` first. */
  stillLive(reader: Reader): boolean {
    return this.live().some((record) => record.sha256 === reader.hash);
  }

  /** Who can watch, for the note on the ticket panel. */
  names(): string[] {
    return this.live().map((record) => record.name);
  }

  private live(): AccessTokenRecord[] {
    return this.tokens.filter((t) => t.audience === "read" && !expired(t));
  }
}
