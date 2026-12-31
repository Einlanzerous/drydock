// scripts/access-token.mts uses the file of the daemon it is run beside (DRY-144).
import { SCRATCH } from "./scratch-env.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const TOKEN = /^\S+\n$/;

/** A checkout with this `.env`, in a home directory of its own. */
function checkout(name: string, env: string) {
  const home = path.join(SCRATCH, name);
  const cwd = path.join(home, "checkout/daemon");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(home, "checkout/.env"), env);
  return {
    run(args: string[], extra: Record<string, string> = {}) {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        ["--import", TSX, path.join(REPO, "scripts/access-token.mts"), ...args],
        { cwd, env: { PATH: process.env.PATH, HOME: home, ...extra }, encoding: "utf8" },
      );
      assert.equal(status, 0, stderr);
      return { stdout, stderr };
    },
    /** The names in a token file, or undefined where there is no file. */
    names(file: string): string[] | undefined {
      const at = path.join(home, file);
      if (!fs.existsSync(at)) return undefined;
      return [...fs.readFileSync(at, "utf8").matchAll(/"name":\s*"([^"]+)"/g)].map((m) => m[1]);
    },
  };
}

test("issue, list and revoke use the port in the checkout's .env", () => {
  const c = checkout("port", "DRYDOCK_PORT=4999\n");
  const file = ".drydock/access-tokens-4999.json";

  const issued = c.run(["issue", "watcher"]);
  // The token and nothing else, with the loader's own line gone to stderr.
  assert.match(issued.stdout, TOKEN);
  assert.match(issued.stderr, /loaded env from .*checkout\/\.env/);
  assert.deepEqual(c.names(file), ["watcher"]);

  assert.match(c.run(["list"]).stdout, /^watcher\tread\t/);
  assert.ok(c.run(["revoke", "watcher", "--audience", "read"]).stderr.includes(file));
  assert.deepEqual(c.names(file), []);
  assert.equal(c.names(".drydock/access-tokens-4317.json"), undefined);
});

test("a port in the real environment wins over the .env", () => {
  const c = checkout("real-env", "DRYDOCK_PORT=4999\n");
  c.run(["issue", "watcher"], { DRYDOCK_PORT: "4998" });
  assert.deepEqual(c.names(".drydock/access-tokens-4998.json"), ["watcher"]);
  assert.equal(c.names(".drydock/access-tokens-4999.json"), undefined);
});

test("a token file named only in the .env is the one used", () => {
  const c = checkout("named", "DRYDOCK_ACCESS_TOKENS_FILE=~/elsewhere/tokens.json\n");
  c.run(["issue", "watcher"]);
  assert.deepEqual(c.names("elsewhere/tokens.json"), ["watcher"]);
});
