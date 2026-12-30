// Signed sign-in tokens (DRY-27) and the access-token file (DRY-106).
import { SCRATCH } from "./scratch-env.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

process.env.DRYDOCK_AUTH_SECRET = "unit-test-signing-secret";
const { mintToken, verifyToken, bearerFrom } = await import("../src/auth/tokens.js");
const files = await import("../src/auth/access-token-file.js");

const user = { id: "u1", name: "Una", tokenEpoch: 3 };
const why = (token: string, aud: "api" | "stream" = "api") => {
  const result = verifyToken(token, aud);
  return result.ok ? "ok" : result.reason;
};

test("a token proves who it was minted for", () => {
  assert.deepEqual(verifyToken(mintToken(user, "api", 60 * 1000), "api"), {
    ok: true,
    identity: { id: "u1", name: "Una", epoch: 3 },
  });
});

test("a token is good for its own audience only", () => {
  assert.equal(why(mintToken(user, "stream", 60 * 1000)), "wrong-audience");
  assert.equal(why(mintToken(user, "api", 60 * 1000), "stream"), "wrong-audience");
});

test("an expired token is refused", () => {
  assert.equal(why(mintToken(user, "api", -1)), "expired");
});

test("a changed or forged token is refused", () => {
  const [version, payload, signature] = mintToken(user, "api", 60 * 1000).split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  const other = Buffer.from(JSON.stringify({ ...claims, u: "u2" })).toString("base64url");
  assert.equal(why(`${version}.${other}.${signature}`), "bad-signature");
  assert.equal(why(`${version}.${payload}.`), "bad-signature");
  // Right length in characters, wrong in bytes: an answer, not a throw.
  assert.equal(why(`${version}.${payload}.é${signature.slice(1)}`), "bad-signature");
  assert.equal(why(`dd0.${payload}.${signature}`), "malformed");
  assert.equal(why("nonsense"), "malformed");
});

test("only a Bearer header carries a token", () => {
  assert.equal(bearerFrom("Bearer abc"), "abc");
  assert.equal(bearerFrom("bearer abc"), "abc");
  for (const header of [undefined, "", "abc", "Basic abc", "Bearer a b"]) {
    assert.equal(bearerFrom(header), undefined, String(header));
  }
});

test("each kind of access token says what it is", () => {
  for (const audience of files.AUDIENCES) {
    const token = files.newToken(audience);
    assert.ok(token.startsWith(files.PREFIXES[audience]), audience);
    assert.ok(files.mentionsAccessToken(`?token=${token}`), audience);
  }
  assert.equal(files.mentionsAccessToken("dd1.payload.signature"), false);
});

test("the token file reads back, and a damaged one throws without quoting itself", () => {
  const file = path.join(SCRATCH, "tokens", "access.json");
  assert.deepEqual(files.readTokenFile(file), []);
  const record = {
    name: "watcher",
    audience: "read",
    sha256: files.hashToken("ddread_x"),
    createdAt: 1,
    expiresAt: null,
  };
  files.writeTokenFile(file, [record]);
  assert.deepEqual(files.readTokenFile(file), [record]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(files.expired(record), false);
  assert.equal(files.expired({ ...record, expiresAt: 10 }, 10), true);

  // A missing expiry must not read as "never".
  const { expiresAt: _, ...undated } = record;
  fs.writeFileSync(file, JSON.stringify({ version: 1, tokens: [undated] }));
  assert.throws(() => files.readTokenFile(file), /bad expiresAt/);
  fs.writeFileSync(file, "ddread_secret{");
  assert.throws(() => files.readTokenFile(file), { message: "not valid JSON" });
});
