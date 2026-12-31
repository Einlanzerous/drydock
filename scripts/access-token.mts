// Issue, list and revoke the tokens that let another service watch ticketed runs
// (DRY-106), answer their gates (DRY-109) or start them (DRY-139). One token
// does one of those.
//
//   node --import tsx scripts/access-token.mts issue switchyard | signet set …
//   node --import tsx scripts/access-token.mts issue switchyard --expires 2027-06-30
//   node --import tsx scripts/access-token.mts issue switchyard --audience answer | …
//   node --import tsx scripts/access-token.mts list
//   node --import tsx scripts/access-token.mts revoke switchyard --audience read
//
// RUN IT FROM THE CHECKOUT THE DAEMON RUNS FROM. The file is per port, and the
// port comes from that checkout's `.env`, unless DRYDOCK_PORT is set here; every
// command prints the path it used to stderr. No restart is needed: the daemon
// re-reads the file.
//
// A token can be printed once and never again, since only its hash is kept.
import { parseArgs } from "node:util";
import {
  AUDIENCES,
  expired,
  hashToken,
  NAME_PATTERN,
  newToken,
  readTokenFile,
  writeTokenFile,
  type Audience,
} from "../daemon/src/auth/access-token-file.js";

// The daemon's own `.env` loader, before the config reads anything (DRY-144):
// without it this wrote to the default port's file. It announces the file it
// found on stdout, and `issue` is made to be piped, so its stdout must hold the
// token and nothing else. Hence the late imports.
console.log = console.error;
await import("../daemon/src/env.js");
const { CONFIG } = await import("../daemon/src/config.js");
const { expandHome } = await import("../daemon/src/repos.js");

const USAGE = `usage: access-token.mts issue <name> [--audience read|answer|start] [--expires YYYY-MM-DD] [--show]
       access-token.mts list
       access-token.mts revoke <name> --audience <audience>
`;

const say = (line: string): void => void process.stderr.write(`${line}\n`);
function fail(why: string): never {
  say(`drydock: ${why}`);
  process.exit(1);
}

/** The end of that day in UTC, so a token works through the date it names. */
function endOfDay(date: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) fail(`--expires takes YYYY-MM-DD, not "${date}"`);
  const [year, month, day] = match.slice(1).map(Number);
  const start = new Date(Date.UTC(year, month - 1, day));
  // Date rolls 31 June over into July rather than refusing it.
  if (start.getUTCMonth() !== month - 1 || start.getUTCDate() !== day) {
    fail(`there is no ${date}`);
  }
  const end = Date.UTC(year, month - 1, day + 1);
  if (end <= Date.now()) fail(`${date} is already over`);
  return end;
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      expires: { type: "string" },
      audience: { type: "string" },
      show: { type: "boolean", default: false },
    },
  });
} catch (err) {
  say(USAGE);
  fail(err instanceof Error ? err.message : String(err));
}
const { values, positionals } = args;
const [command, name, ...extra] = positionals;

const file = expandHome(CONFIG.auth.accessTokensFile);
/** Refuses to go on over a file it can't read: rewriting it would drop tokens. */
function onFile() {
  try {
    return readTokenFile(file);
  } catch (err) {
    fail(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
function wantName(): string {
  if (!name || extra.length > 0) {
    say(USAGE);
    fail("one name is needed");
  }
  if (!NAME_PATTERN.test(name)) fail("a name is 1 to 32 of a-z, 0-9 and -");
  return name;
}

switch (command) {
  case "issue": {
    const who = wantName();
    const audience = (values.audience ?? "read") as Audience;
    if (!AUDIENCES.includes(audience)) {
      fail("--audience is read or answer, or start. No token does both watching and answering: issue one of each");
    }
    const expiresAt = values.expires === undefined ? null : endOfDay(values.expires);
    // Before anything is written, so a refusal leaves nothing behind.
    if (process.stdout.isTTY && !values.show) {
      fail("this would print the token on your screen. Pipe it somewhere, or add --show");
    }
    const tokens = onFile();
    if (tokens.some((t) => t.name === who && t.audience === audience)) {
      fail(`${who} already has a token for that (${audience}). Revoke it first`);
    }
    const token = newToken(audience);
    writeTokenFile(file, [
      ...tokens,
      { name: who, audience, sha256: hashToken(token), createdAt: Date.now(), expiresAt },
    ]);
    process.stdout.write(`${token}\n`);
    say(`issued to ${who}, audience ${audience}, ${expiresAt === null ? "until revoked" : `through ${values.expires} UTC`}`);
    if (!CONFIG.auth.enabled) {
      say("note: auth is off here, so anyone who can reach the port can do anything without a token");
    }
    break;
  }
  case "list": {
    const tokens = onFile();
    if (tokens.length === 0) say("no access tokens");
    for (const t of tokens) {
      const until =
        t.expiresAt === null
          ? "until revoked"
          : expired(t)
            ? "EXPIRED"
            : `through ${day(t.expiresAt - 1)} UTC`;
      process.stdout.write(`${t.name}\t${t.audience}\tcreated ${day(t.createdAt)}\t${until}\n`);
    }
    break;
  }
  case "revoke": {
    const who = wantName();
    // Required, so taking back one kind can't take the other along unnoticed.
    if (!values.audience) fail("say which kind: --audience read, answer or start");
    const tokens = onFile();
    const kept = tokens.filter((t) => t.name !== who || t.audience !== values.audience);
    if (kept.length === tokens.length) fail(`${who} has no ${values.audience} token`);
    writeTokenFile(file, kept);
    say(`revoked. Open connections close within 5 seconds`);
    break;
  }
  default:
    say(USAGE);
    process.exit(1);
}
say(`file: ${file}`);
