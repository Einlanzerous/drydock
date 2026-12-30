// What `POST /api/sessions` lets a caller put in a PTY's environment (DRY-66).
import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizeSpawnEnv } from "../src/spawn-env.js";
import { INHERITED_SESSION_MARKERS } from "../src/supervisor/markers.js";

/** The refusal, which must name the key: a silent filter is the bug. */
function refused(raw: unknown, mentions: string): void {
  const result = sanitizeSpawnEnv(raw);
  assert.equal(result.ok, false, `accepted ${JSON.stringify(raw)}`);
  if (!result.ok) assert.ok(result.error.includes(mentions), result.error);
}

test("an ordinary value is passed on as it was sent", () => {
  const env = { TASK_KEY: "DRY-1", EMPTY: "", UTF8: "é=1" };
  assert.deepEqual(sanitizeSpawnEnv(env), { ok: true, env });
});

test("absent and empty both mean nothing to add", () => {
  for (const raw of [undefined, null, {}]) {
    assert.deepEqual(sanitizeSpawnEnv(raw), { ok: true, env: undefined });
  }
});

test("only an object of strings is accepted", () => {
  for (const raw of ["A=1", 1, ["A=1"]]) refused(raw, "object");
  refused({ A: 1 }, "A");
  refused({ A: ["x"] }, "array");
  refused({ A: null }, "A");
  refused({ A: "x\0y" }, "NUL");
});

test("a key that is not an upper-case name is refused", () => {
  for (const key of ["path", "http_proxy", "1A", "A=B", "A B", "A\0"]) {
    refused({ [key]: "x" }, JSON.stringify(key));
  }
});

test("keys that change what the daemon runs are refused", () => {
  const denied = [
    "PATH", "NODE_OPTIONS", "BASH_ENV", "ENV", "IFS", "SHELLOPTS", "PS4", "HOME", "SHELL",
    "ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "NO_PROXY",
    "CLAUDE_CONFIG_DIR", "TERM",
    "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DRYDOCK_URL",
  ];
  for (const key of denied) refused({ OK: "1", [key]: "x" }, `env.${key}`);
});

test("keys the supervisor would strip are refused rather than lost", () => {
  for (const key of INHERITED_SESSION_MARKERS) refused({ [key]: "x" }, `env.${key}`);
});

test("the size caps hold at their edges", () => {
  const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`K${i}`, ""]));
  assert.equal(sanitizeSpawnEnv(keys(64)).ok, true);
  refused(keys(65), "64");
  assert.equal(sanitizeSpawnEnv({ A: "x".repeat(4096) }).ok, true);
  refused({ A: "x".repeat(4097) }, "4096");
  // Bytes, not characters.
  refused({ A: "é".repeat(2049) }, "4096");
  const block = Object.fromEntries(["A", "B", "C", "D", "E"].map((k) => [k, "x".repeat(4000)]));
  refused(block, "cap");
});
