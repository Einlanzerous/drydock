// How config.ts reads the environment (DRY-146). It reads it once, at import,
// so each case is a process of its own with nothing else in its environment.
import "./scratch-env.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { launchPermissionMode, staleWindowError } = await import("../src/config.js");

function load(env: Record<string, string>) {
  const out = execFileSync(process.execPath, ["--import", "tsx", path.join(HERE, "print-config.ts")], {
    cwd: path.join(HERE, ".."),
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });
  return JSON.parse(out) as typeof import("../src/config.js");
}

test("nothing set boots, with sign-in off", () => {
  const { CONFIG, CONFIG_ERRORS } = load({});
  assert.deepEqual(CONFIG_ERRORS, []);
  assert.equal(CONFIG.auth.mode, "off");
  assert.equal(CONFIG.port, 4317);
  assert.equal(CONFIG.autonomous.permissionMode, "manual");
  assert.equal(CONFIG.log.onUncaught, "exit");
});

test("a password turns sign-in on, and the flag asks for accounts", () => {
  assert.equal(load({ DRYDOCK_AUTH_PASSWORD: "long-enough" }).CONFIG.auth.mode, "single");
  assert.equal(load({ DRYDOCK_AUTH_PASSWORD_HASH: "scrypt$x" }).CONFIG.auth.mode, "single");
  assert.equal(load({ DRYDOCK_MULTI_USER: "True" }).CONFIG.auth.mode, "multi");
  assert.equal(load({ DRYDOCK_MULTI_USER: "off" }).CONFIG.auth.mode, "off");
});

test("a value that would weaken sign-in in silence is an error", () => {
  for (const [name, value] of [
    ["DRYDOCK_MULTI_USER", "ture"],
    ["DRYDOCK_AUTH_PASSWORD", "seven77"],
    ["DRYDOCK_AUTH_PASSWORD_HASH", "not-a-hash"],
    ["DRYDOCK_EXIT_ON_UNCAUGHT", "sometimes"],
  ]) {
    const errors = load({ [name]: value }).CONFIG_ERRORS;
    assert.equal(errors.length, 1, `${name}=${value}: ${errors.join(" / ")}`);
    assert.ok(errors[0].includes(name), errors[0]);
  }
});

test("a knob that 0 turns off keeps its 0, and an empty one is unset", () => {
  const off = load({ DRYDOCK_WS_PING_MS: "0", DRYDOCK_WORKTREE_REAP_MS: "0" }).CONFIG;
  assert.equal(off.wsPingMs, 0);
  const unset = load({ DRYDOCK_WS_PING_MS: " " }).CONFIG;
  assert.equal(unset.wsPingMs, 25 * 1000);
});

test("a number that does not parse falls back instead of switching the feature off", () => {
  const { CONFIG } = load({ DRYDOCK_SCROLLBACK_BYTES: "8mb", DRYDOCK_LOG_MAX_BYTES: "0" });
  assert.equal(CONFIG.scrollbackBytes, 1_048_576);
  assert.equal(CONFIG.log.maxBytes, 8_388_608);
});

test("an unknown permission mode never reaches a spawn", () => {
  const { CONFIG } = load({ DRYDOCK_AUTONOMOUS_PERMISSION_MODE: "yolo" });
  assert.equal(CONFIG.autonomous.permissionMode, "manual");
});

test("the mode a session is really started in, caller's flags included", () => {
  assert.equal(launchPermissionMode("manual", []), "default");
  assert.equal(launchPermissionMode("manual", ["--permission-mode", "auto"]), "auto");
  assert.equal(launchPermissionMode("auto", ["--permission-mode=manual"]), "default");
  assert.equal(
    launchPermissionMode("manual", ["--dangerously-skip-permissions", "--permission-mode", "plan"]),
    "bypassPermissions",
  );
  // After `--` it is the prompt, not a flag.
  assert.equal(launchPermissionMode("manual", ["--", "--dangerously-skip-permissions"]), "default");
});

test("a staleness window too small to be honest is refused", () => {
  assert.match(String(staleWindowError({ staleAfterMs: 20 * 1000, ttlMs: 20 * 1000 })), /too small/);
  assert.equal(staleWindowError({ staleAfterMs: 0, ttlMs: 20 * 1000 }), undefined);
  assert.equal(staleWindowError({ staleAfterMs: 1000, watchGapMs: 100, ttlMs: 500 }), undefined);
});
