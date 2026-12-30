// Puts a unit-test process in a scratch posture before a daemon module reads it
// (DRY-146). config.ts reads process.env once, at import, and a shell inside a
// Drydock session carries the live daemon's DRYDOCK_* (database, password,
// tracker token). Import this FIRST, and daemon modules with `await import()`.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after } from "node:test";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("DRYDOCK_")) delete process.env[key];
}

export const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "drydock-unit-"));
process.env.DRYDOCK_LOG_FILE = "";
process.env.DRYDOCK_AUTH_KEY_FILE = path.join(SCRATCH, "auth-key");
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));
