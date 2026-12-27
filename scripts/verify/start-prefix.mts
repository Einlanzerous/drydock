// A `ddstart_` credential that is not on file is refused everywhere (DRY-138).
//
// With auth off the daemon treats a credential it does not recognise as the
// owner, so one in an access token's shape must never get that far. Every route
// and socket is asked, in every auth mode, with such a credential in the header
// and in the URL: once with no token file, and once with an unexpired `start`
// record on it, for some other token. What an issued start token (DRY-139) can
// and cannot do is ticket-runs.mts.
//
//   (cd daemon && PORT=4450 node --import tsx ../scripts/verify/start-prefix.mts)
//
// The rig and the route list are access-rig.mts's. Without DRY106_DATABASE_URL
// the three database runs, multi-user among them, SKIP. See README.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import {
  bearer,
  check,
  Client,
  daemonLog,
  DATABASE_URL,
  daemons,
  type Headers,
  inRun,
  issue,
  METHODS,
  MODES,
  type Mode,
  ONLY,
  open,
  PORT,
  reap,
  ROOT,
  routesOf,
  script,
  skip,
  state,
  stop,
  tally,
  tokenFile,
  VERIFY,
} from "./access-rig.mjs";

/** Made up here, and in the shape of an issued one. */
const START = `ddstart_${crypto.randomBytes(32).toString("base64url")}`;

const RECORD = {
  name: "switchyard",
  audience: "start",
  // Of something else: START itself is on no file.
  sha256: crypto.createHash("sha256").update(crypto.randomBytes(32)).digest("hex"),
  createdAt: Date.now(),
  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
};

function listStart(port: number): void {
  const file = tokenFile(port);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, tokens: [RECORD] }));
}

const onFile = (port: number): Record<string, unknown>[] =>
  (JSON.parse(fs.readFileSync(tokenFile(port), "utf8")) as { tokens: Record<string, unknown>[] }).tokens;

/** The status an upgrade request is answered with; 101 if a socket opened. */
function upgrade(port: number, url: string, headers: Headers): Promise<number> {
  return new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: url,
      headers: {
        ...headers,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 101);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(0));
    req.setTimeout(5_000, () => req.destroy());
    req.end();
  });
}

const isOpenToAnyone = (method: string, route: string): boolean =>
  method === "OPTIONS" ||
  route === "/healthz" ||
  route === "/readyz" ||
  (route === "/api/auth/info" && method === "GET");

/** The ways the credential can arrive. */
function ways(owner: string | undefined): { name: string; headers: Headers; query: string }[] {
  const basic = Buffer.from("x:y").toString("base64");
  return [
    { name: "bearer", headers: bearer(START), query: "" },
    { name: "no scheme", headers: { Authorization: START }, query: "" },
    { name: "another scheme", headers: { Authorization: `Basic ${basic} ${START}` }, query: "" },
    { name: "URL", headers: {}, query: `?token=${START}` },
    { name: "URL beside the owner's header", headers: bearer(owner), query: `?token=${START}` },
    { name: "URL, percent-encoded", headers: {}, query: `?token=${START.replace("s", "%73")}` },
    { name: "second token in the URL", headers: {}, query: `?token=x&token=${START}` },
  ];
}

/** `hook` is read once by the caller: a daemon that lets this in may kill the run. */
async function sweep(c: Client, id: string, hook: Headers, label: string): Promise<void> {
  const { routes, unknown } = routesOf(ROOT);
  check(`${label}: every pathname in server.ts is accounted for`, unknown.length === 0, unknown.join(" | "));
  // And a path no route claims, which must not fall through to a 404 either.
  const paths = [...routes.map((r) => r.path), "/api/no-such-route"];
  const before = await state(c);
  for (const way of ways(c.owner)) {
    const wrong: string[] = [];
    const wrongSockets: string[] = [];
    let asked = 0;
    for (const route of paths) {
      const url = route.replace("{id}", id) + way.query;
      // With the session's own hook key, so a hook would be answered if the
      // credential were let past.
      const headers = { ...(route.startsWith("/hook/") ? hook : {}), ...way.headers };
      for (const method of METHODS) {
        if (isOpenToAnyone(method, route)) continue;
        const body = method === "GET" || method === "HEAD" ? undefined : {};
        // Short: a daemon that lets a hook in holds it open on a gate.
        const status = await c.call(method, url, undefined, body, headers, 1_000).then(
          (r) => r.status,
          () => "no answer",
        );
        asked++;
        if (status !== 401) wrong.push(`${method} ${route} ${status}`);
      }
      const status = await upgrade(c.port, url, headers);
      if (status !== 401) wrongSockets.push(`${route} ${status}`);
    }
    check(`${label}, ${way.name}: ${asked} requests, all 401`, asked > 0 && wrong.length === 0, wrong.slice(0, 4).join(", "));
    check(`${label}, ${way.name}: ${paths.length} upgrades, all 401`, wrongSockets.length === 0, wrongSockets.slice(0, 4).join(", "));
  }
  check(`${label}: nothing changed`, (await state(c)) === before);
}

async function run(mode: Mode, port: number): Promise<void> {
  const { daemon, c } = await open(mode, port);
  // Ticketed, so it is one an access token could be let watch.
  const id = await c.spawn({ ticket: "DRY-1" });
  const attach = `/api/sessions/${id}/attach`;
  check("(the attach socket opens for the owner)", (await upgrade(port, attach, bearer(c.owner))) === 101);

  const hook = c.hookHeaders(id);
  await sweep(c, id, hook, "no token file");
  listStart(port);
  await sweep(c, id, hook, "start record on file");

  const anyone = [
    (await c.call("GET", "/healthz", START)).status,
    (await c.call("GET", "/readyz", START)).status,
    (await c.call("GET", "/api/auth/info", START)).status,
    (await c.call("OPTIONS", "/api/sessions", START)).status,
  ];
  check("the routes open to anyone still answer it", anyone.join() === "200,200,200,204", anyone.join());
  check("the owner still gets in", (await c.call("GET", "/api/sessions", c.owner)).status === 200);
  // The other two kinds keep working from a file that also lists a start record.
  const read = await issue(port, "switchyard");
  const answer = await issue(port, "switchyard", "--audience", "answer");
  check("a read token beside it still lists", (await c.call("GET", "/api/sessions", read)).status === 200);
  check("a read token beside it still attaches", (await upgrade(port, attach, bearer(read))) === 101);
  const answered = await c.call("POST", `/api/sessions/${id}/permission`, answer, {});
  // With accounts a private run is unknown to it (DRY-109); elsewhere the empty
  // body is what it gets told about. Either is the answer route, not the door.
  const expected = mode.auth === "multi" ? 404 : 400;
  check("an answer token beside it still reaches its route", answered.status === expected, answered.status);
  check("the start token is still refused", (await c.call("GET", "/api/sessions", START)).status === 401);

  await c.call("POST", `/api/sessions/${id}/kill`, c.owner);
  await stop(daemon);
}

/** The host script issues one (DRY-139), and leaves others alone. */
async function hostScript(port: number): Promise<void> {
  inRun("script");
  console.log("\n=== the script ===");
  const made = await script(port, ["issue", "x", "--audience", "start"]);
  const token = made.out.trim();
  check("--audience start issues a ddstart_ token", made.code === 0 && token.startsWith("ddstart_"), made.code ?? "");
  check("and files only its hash", !fs.readFileSync(tokenFile(port), "utf8").includes(token));
  listStart(port);
  const kept = (): boolean =>
    JSON.stringify(onFile(port).find((t) => t.audience === "start")) === JSON.stringify(RECORD);
  const issued = await script(port, ["issue", "switchyard"]);
  check("issuing under the same name keeps the record", issued.code === 0 && onFile(port).length === 2 && kept());
  const revoked = await script(port, ["revoke", "switchyard", "--audience", "read"]);
  check("revoking another kind keeps it", revoked.code === 0 && onFile(port).length === 1 && kept());
  const listed = await script(port, ["list"]);
  check("list shows it", /^switchyard\tstart\t/m.test(listed.out));
}

try {
  if (!ONLY || ONLY.includes("script")) await hostScript(PORT + 1);
  for (const mode of MODES) {
    if (ONLY && !ONLY.includes(mode.label)) continue;
    if (mode.db && !DATABASE_URL) {
      skip(mode.label, "DRY106_DATABASE_URL is not set");
      continue;
    }
    fs.rmSync(tokenFile(PORT), { force: true });
    await run(mode, PORT);
  }
  if (fs.existsSync(`${VERIFY}/daemon.log`)) {
    inRun("log");
    check("the token is not in the daemon log", !daemonLog().includes(START));
  }
} catch (err) {
  check("the harness ran to the end", false, err instanceof Error ? err.message : String(err));
} finally {
  for (const child of daemons) child.kill("SIGKILL");
  reap();
  fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${tally.passes} passed, ${tally.failures} failed, ${tally.skipped} skipped`);
process.exit(tally.failures ? 1 : 0);
