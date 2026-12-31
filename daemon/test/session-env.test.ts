// What a session gets of the daemon's environment (DRY-147).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { INHERITED_SESSION_MARKERS } from "../src/supervisor/markers.js";
import { parseSessionEnv, sessionEnv } from "../src/supervisor/session-env.js";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const all = (names: string[]) => Object.fromEntries(names.map((n) => [n, `value of ${n}`]));
const passed = (names: string[], extra?: string[]): string[] =>
  Object.keys(sessionEnv(all(names), {}, extra).env);

test("no setting the daemon reads or documents gets through", () => {
  const texts = ["config.ts", "agent-prompt.ts", "../../.env.example"].map((f) =>
    fs.readFileSync(path.join(SRC, f), "utf8"),
  );
  const names = [...new Set(texts.join("\n").match(/\bDRYDOCK_[A-Z0-9_]+/g))];
  // The ones the ticket is about, so that a broken scan can't pass.
  for (const secret of ["DRYDOCK_SWITCHYARD_TOKEN", "DRYDOCK_JIRA_TOKEN", "DRYDOCK_DATABASE_URL",
    "DRYDOCK_AUTH_PASSWORD", "DRYDOCK_AUTH_PASSWORD_HASH", "DRYDOCK_AUTH_SECRET"]) {
    assert.ok(names.includes(secret), secret);
  }
  assert.deepEqual(passed([...names, "DRYDOCK_NOT_INVENTED_YET"]), []);
  assert.deepEqual(passed(names, ["*"]), []);
});

test("a name nobody listed stays out, and is reported", () => {
  const { env, withheld } = sessionEnv(all(["PATH", "PGPASSWORD", "SOME_API_TOKEN"]), {});
  assert.deepEqual(Object.keys(env), ["PATH"]);
  assert.deepEqual(withheld, ["PGPASSWORD", "SOME_API_TOKEN"]);
});

test("what a session needs is passed on", () => {
  const needed = [
    "PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TZ", "TMPDIR", "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK", "https_proxy", "NODE_EXTRA_CA_CERTS",
    "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK",
    "ANTHROPIC_API_KEY", "AWS_PROFILE", "FNM_DIR", "BUN_INSTALL", "NODE_OPTIONS", "GIT_SSH",
  ];
  assert.deepEqual(passed(needed), needed);
});

test("what the daemon adds arrives, over what was inherited", () => {
  const added = { DRYDOCK_SESSION_ID: "inner", DRYDOCK_SESSION_KEY: "k", TERM: "xterm-256color", MY_TASK: "1" };
  const { env, withheld } = sessionEnv({ DRYDOCK_SESSION_ID: "outer", TERM: "dumb", MY_TASK: "0" }, added);
  assert.deepEqual(env, added);
  assert.deepEqual(withheld, []);
});

test("the claude session markers never arrive, whoever sent them", () => {
  const markers = [...INHERITED_SESSION_MARKERS];
  const { env, stripped } = sessionEnv(all(markers), {}, ["*"]);
  assert.deepEqual(env, {});
  assert.deepEqual(stripped, markers);
  assert.deepEqual(sessionEnv({}, all(markers)).env, {});
});

test("DRYDOCK_SESSION_ENV passes on what it names", () => {
  const names = ["KUBE_A", "KUBE_B", "MINE", "MINE_TOO"];
  const parse = (raw: string) => {
    const errors: string[] = [];
    return { extra: parseSessionEnv(raw, errors), errors };
  };
  const { extra, errors } = parse(" KUBE_*, MINE ,");
  assert.deepEqual(errors, []);
  assert.deepEqual(passed(names, extra), ["KUBE_A", "KUBE_B", "MINE"]);
  assert.deepEqual(passed(names, parse("*").extra), names);
  assert.deepEqual(parseSessionEnv(undefined, []), []);
  for (const bad of ["DRYDOCK_*", "A B", "*_TOKEN", "DRYDOCK_AUTH_PASSWORD"]) {
    assert.equal(parse(bad).errors.length, 1, bad);
  }
  // A value put there by mistake must not be printed at boot.
  assert.ok(!parse("MY_VAR=hunter2").errors[0].includes("hunter2"));
});
