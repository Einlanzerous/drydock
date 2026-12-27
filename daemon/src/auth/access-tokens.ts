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
  AUDIENCES,
  expired,
  hashToken,
  PREFIXES,
  readTokenFile,
  type AccessTokenRecord,
  type Audience,
} from "./access-token-file.js";

/** Whoever sent an access token. Has no user id, because it is not a person. */
interface Holder<A extends Audience> {
  audience: A;
  /** The name the token was issued under. */
  consumer: string;
  /** Identifies the TOKEN, so revoking one never touches another. Never logged. */
  hash: string;
}

/** May watch ticketed sessions, and nothing else (DRY-106). */
export type Reader = Holder<"read">;
/** May answer a waiting gate on one, and nothing else (DRY-109). */
export type Answerer = Holder<"answer">;
/** May start a ticket's run and look it up, and nothing else (DRY-139). */
export type Starter = Holder<"start">;
/** A union, so handing one kind's code the other kind does not compile. */
export type TokenHolder = Reader | Answerer | Starter;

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
    const list = (audience: Audience): string => this.names(audience).join(",") || "(none)";
    log.info("access tokens loaded", {
      file: this.file,
      read: list("read"),
      answer: list("answer"),
      start: list("start"),
    });
    if (AUDIENCES.some((audience) => this.names(audience).length > 0) && !CONFIG.auth.enabled) {
      log.warn(
        "access tokens exist but auth is off — they limit their holder and protect nothing: a request with no token can still do anything",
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

  /** Whose token this is, or null for any reason it does not work. */
  holder(token: string): TokenHolder | null {
    const audience = AUDIENCES.find((a) => token.startsWith(PREFIXES[a]));
    if (!audience) return null;
    this.refresh();
    const hash = hashToken(token);
    const presented = Buffer.from(hash, "hex");
    let found: AccessTokenRecord | undefined;
    // No early exit: how long this takes must not say which entry matched.
    for (const record of this.live(audience)) {
      if (crypto.timingSafeEqual(presented, Buffer.from(record.sha256, "hex"))) found = record;
    }
    return found ? ({ audience, consumer: found.name, hash } as TokenHolder) : null;
  }

  /** Is a holder who already got in still welcome? Call `refresh()` first. */
  stillLive(holder: TokenHolder): boolean {
    return this.live(holder.audience).some((record) => record.sha256 === holder.hash);
  }

  /** Who holds a working token of this kind. */
  names(audience: Audience): string[] {
    return this.live(audience).map((record) => record.name);
  }

  private live(audience: Audience): AccessTokenRecord[] {
    return this.tokens.filter((t) => t.audience === audience && !expired(t));
  }
}
