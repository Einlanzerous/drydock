// The access-token file (DRY-106): what a token looks like and how the file that
// lists them is read and written.
//
// Pure on purpose: no CONFIG, no log. `scripts/access-token.mts` writes this
// file and the daemon reads it, and one module holding both halves is what stops
// the two from disagreeing about a format nobody else checks.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * What a token may do, and the prefix that says so: watch ticketed runs
 * (DRY-106), answer a waiting gate on one (DRY-109), or start a ticket's run
 * (DRY-139). One of them. A record holds a single audience, so no token ever
 * does two.
 *
 * A new kind needs its prefix reserved a release early. A daemon with auth off
 * treats any credential it does not recognise as the owner. See RESERVED_PREFIXES.
 */
export const PREFIXES = { read: "ddread_", answer: "ddanswer_", start: "ddstart_" } as const;
export type Audience = keyof typeof PREFIXES;
export const AUDIENCES = Object.keys(PREFIXES) as Audience[];

/**
 * Prefixes of kinds this build cannot issue and never honours, so that it
 * refuses one: how the next kind is reserved a release early (DRY-138). Kept
 * apart from PREFIXES, so a record on file for one is inert. A build that can
 * issue the kind moves it there.
 */
const RESERVED_PREFIXES: readonly string[] = [];

export const NAME_PATTERN = /^[a-z0-9-]{1,32}$/;

export interface AccessTokenRecord {
  /** Who holds it. Unique per audience, so one consumer can hold two kinds. */
  name: string;
  /**
   * What it may do. Kept as a plain string: a kind this build does not know is
   * preserved when the file is rewritten and never honoured.
   */
  audience: string;
  /** Hex SHA-256 of the whole token. A slow hash buys nothing over 256 random bits. */
  sha256: string;
  createdAt: number;
  /** Epoch ms it stops working, or null for "until revoked". */
  expiresAt: number | null;
}

interface AccessTokenFile {
  version: 1;
  tokens: AccessTokenRecord[];
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function newToken(audience: Audience): string {
  return PREFIXES[audience] + crypto.randomBytes(32).toString("base64url");
}

/** Does this text carry an access token of any kind, wherever in it that sits? */
export function mentionsAccessToken(text: string): boolean {
  return [...Object.values(PREFIXES), ...RESERVED_PREFIXES].some((p) => text.includes(p));
}

export function expired(record: AccessTokenRecord, now = Date.now()): boolean {
  return record.expiresAt !== null && now >= record.expiresAt;
}

function parseRecord(value: unknown, at: number): AccessTokenRecord {
  const r = value as Partial<AccessTokenRecord> | null;
  const bad = (field: string): never => {
    // Names the field, never its value: this message is logged.
    throw new Error(`token ${at + 1} has a bad ${field}`);
  };
  if (!r || typeof r !== "object") return bad("shape");
  if (typeof r.name !== "string" || !NAME_PATTERN.test(r.name)) return bad("name");
  if (typeof r.audience !== "string" || !r.audience) return bad("audience");
  if (typeof r.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.sha256)) return bad("sha256");
  if (!Number.isFinite(r.createdAt)) return bad("createdAt");
  // A missing expiry is malformed rather than "never": only an explicit null
  // may mean a token lasts for good.
  if (r.expiresAt !== null && !Number.isFinite(r.expiresAt)) return bad("expiresAt");
  return {
    name: r.name,
    audience: r.audience,
    sha256: r.sha256,
    createdAt: r.createdAt as number,
    expiresAt: r.expiresAt as number | null,
  };
}

/** Every token on file. A missing file is none; anything unreadable throws. */
export function readTokenFile(file: string): AccessTokenRecord[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  let parsed: Partial<AccessTokenFile> | null;
  try {
    parsed = JSON.parse(text) as Partial<AccessTokenFile> | null;
  } catch {
    // Not the parser's own message, which quotes the text it choked on.
    throw new Error("not valid JSON");
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.tokens)) {
    throw new Error("not a version 1 access-token file");
  }
  return parsed.tokens.map(parseRecord);
}

/** Written then renamed, so the daemon never reads half a file. */
export function writeTokenFile(file: string, tokens: AccessTokenRecord[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const body: AccessTokenFile = { version: 1, tokens };
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
