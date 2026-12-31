// DRY-106: a read token can watch ticketed sessions and do nothing else.
//
// The claims with teeth are negative, so each is paired with the same request
// made by the owner: a daemon that refused everybody would otherwise pass. And
// refusal is checked by EFFECT as well as by status, since a 403 written after
// the damage is still a 403.
//
// RIG — nothing to start by hand; it runs its own daemons on 4422-4424:
//   docker run -d --rm --name dry106-pg -e POSTGRES_PASSWORD=dry106 \
//     -p 127.0.0.1:55416:5432 --tmpfs /var/lib/postgresql/data postgres:17-alpine
//   (cd daemon && DRY106_DATABASE_URL=postgres://postgres:dry106@127.0.0.1:55416/postgres \
//     node --import tsx ../scripts/verify/read-token.mts)
// A THROWAWAY database. Without one the three Postgres runs SKIP, `multi` among
// them. ONLY=off,single-pg picks runs (`script` is the part before them), and
// with a PORT each they can go side by side, as the README does.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<a broken copy>. The README
// lists the copies and the measured counts.
import { spawn as spawnChild } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import {
  bearer, check, Client, CWD, DATABASE_URL, daemonLog, daemons, env, type Headers, inRun, issue,
  issued, METHODS, type Mode, MODES, ONLY, open, openGate, outputOf, PASSWORD, PORT, reap, REPO,
  RING_BYTES, ROOT, routesOf, script, skip, sleep, start, state, stop, tally, type Terminal,
  tokenFile, until, VERIFY,
} from "./access-rig.mjs";
import type { SessionInfo } from "./api.mjs";

/** What the ticket promises. */
const REVOKED_WITHIN_MS = 5_000;
const BACKLOG_BYTES = 4 * 1024 * 1024;

/** What a reader may have. Everything else in server.ts is a 403. */
const allowed = (method: string, route: string): boolean =>
  ["/healthz", "/readyz"].includes(route) ||
  (method === "GET" &&
    [
      "/api/auth/info",
      "/api/sessions",
      "/api/events",
      "/api/sessions/{id}/transcript",
      "/api/sessions/{id}/tools",
    ].includes(route));

const FIELDS = [
  "id", "title", "command", "ticket", "branch", "worktree", "status", "exitCode", "idle", "cols",
  "rows", "createdAt", "pendingPermissions", "autonomous", "origin", "permissionMode", "ownerName",
  "activity", "failure", "model", "endReason",
];

// --- one posture, start to finish -------------------------------------------

async function run(mode: Mode, port: number): Promise<void> {
  const { daemon, c, login } = await open(mode, port);

  // 0. issuing
  const watchers = async () =>
    JSON.stringify((await c.call("GET", "/api/config", c.owner)).json.watchers);
  check("no token file: no watchers named", (await watchers()) === "[]", (await watchers()) ?? "");
  const first = await script(port, ["issue", "switchyard"]);
  const A = first.out.trim();
  issued.push(A);
  check("issue prints the token to stdout and nothing else", /^ddread_[\w-]{43}\n$/.test(first.out));
  check("and not to stderr", A.length > 0 && !first.err.includes(A));
  const B = await issue(port, "second");
  const file = fs.readFileSync(tokenFile(port), "utf8");
  check("the file is 0600", (fs.statSync(tokenFile(port)).mode & 0o777) === 0o600);
  check("the file holds no usable token", !file.includes(A) && !file.includes("ddread_"));
  check(
    "the config names who can watch, with no restart",
    (await watchers()) === '["switchyard","second"]',
    (await watchers()) ?? "",
  );
  const again = await script(port, ["issue", "switchyard"]);
  check("a second token under one name is refused", again.code === 1 && again.out === "");
  const listed = await script(port, ["list"]);
  const hash = (t: string): string => crypto.createHash("sha256").update(t).digest("hex");
  check(
    "list shows names, never a token or its hash",
    listed.out.includes("switchyard") && !listed.out.includes(A) && !listed.out.includes(hash(A)),
  );
  const vague = await script(port, ["revoke", "second"]);
  check("revoke without an audience is refused", vague.code === 1 && (await c.list(B)).length === 0);

  // the sessions everything below is about
  const watched = await c.spawn({ ticket: "DRY-1", args: ["ARGS-MARKER"], cols: 90, rows: 30 });
  const unticketed = await c.spawn({});
  // With a ticket, which the shell never sends: the pairing alone must hide it.
  const zsh = await c.spawn({ command: "sh", args: [], companionOf: watched, ticket: "DRY-1" });
  const hidden = [unticketed, zsh];

  // 1. every route
  const { routes, unknown } = routesOf(ROOT);
  check("every pathname in server.ts is accounted for", unknown.length === 0, unknown);
  check("and there are routes", routes.length > 25, routes.length);
  void c.gate(watched, "Bash", { command: "echo routes" });
  await until(async () => (await c.info(watched))?.pendingPermissions === 1);
  const requestId = await openGate(c, watched);
  const before = await state(c);
  const body = {
    // Something for every route to want: a spawn, an answer, a key press.
    command: "sh", args: ["-c", `touch ${VERIFY}/spawned; sleep 60`], cwd: CWD, ticket: "DRY-1",
    requestId, decision: "allow", name: "intruder", password: PASSWORD, current: PASSWORD,
    tool_name: "Bash", tool_input: { command: "x" }, path: CWD, windows: [], autonomous: false,
  };
  const wrong: string[] = [];
  const asWatched = c.hookHeaders(watched);
  for (const route of routes) {
    for (const method of METHODS) {
      const sent = method === "GET" || method === "HEAD" ? undefined : body;
      // One that never answers has let the reader in, to raise a gate.
      const status = await c
        .call(method, route.path.replace("{id}", watched), A, sent, asWatched, 2_000)
        .then((res) => res.status, () => 0);
      const want = allowed(method, route.path) ? 200 : 403;
      if (status !== want) wrong.push(`${method} ${route.path} → ${status || "no answer"}`);
    }
  }
  check("each route answers a reader as the table says", wrong.length === 0, wrong);
  const odd = await c.call("GET", "/api/nothing-here", A);
  check("an unknown path is a 403 too", odd.status === 403 && /only watch/.test(odd.raw), odd.raw);
  const preflight = await c.call("OPTIONS", "/api/sessions", A);
  check("OPTIONS answers as it does for anyone", preflight.status === 204, preflight.status);
  const otherSocket = await c.attach("x/y", A);
  check("a socket on any other path is a 403", otherSocket.refused()?.startsWith("403") ?? false);
  check(
    "after all of it, nothing started, stopped, resized or answered",
    (await state(c)) === before && !fs.existsSync(`${VERIFY}/spawned`),
  );
  // The half that shows the requests above were worth refusing.
  const ownerAnswer = await c.call("POST", `/api/sessions/${watched}/permission`, c.owner, {
    requestId,
    decision: "deny",
  });
  check("the owner's answer to that gate works", ownerAnswer.status === 200, ownerAnswer.raw);

  // 2. frames
  const mine = await c.attach(watched, c.owner);
  const theirs = await c.attach(watched, A);
  check("a reader attaches", theirs.open(), theirs.refused() ?? "");
  void c.gate(watched, "Bash", { command: "echo frames" });
  const asked = await until(() => theirs.frames.find((f) => f.type === "permission-request"));
  const press = (t: Terminal, typed: string, size: number): void => {
    t.ws.send(JSON.stringify({ type: "input", data: typed }));
    t.ws.send(JSON.stringify({ type: "resize", cols: size, rows: size }));
    t.ws.send(
      JSON.stringify({ type: "permission", requestId: asked?.requestId, decision: "deny" }),
    );
  };
  press(theirs, "READER-TYPED", 77);
  await sleep(700);
  let now = await c.info(watched);
  check("a reader's input is not typed", !outputOf(mine).includes("READER-TYPED"));
  check("a reader's resize does nothing", now?.cols === 90 && now.rows === 30, `${now?.cols}x${now?.rows}`);
  check("a reader's answer leaves the gate open", now?.pendingPermissions === 1);
  press(mine, "OWNER-TYPED", 66);
  // The tty echoes it, so it arrives whatever the program does.
  const echoed = await until(() => outputOf(theirs).includes("OWNER-TYPED"));
  check("the owner's input is typed, and the reader sees it", Boolean(echoed));
  await until(async () => (await c.info(watched))?.pendingPermissions === 0);
  now = await c.info(watched);
  check("the owner's resize and answer work", now?.cols === 66 && now.pendingPermissions === 0);
  const size = theirs.frames.filter((f) => f.type === "size");
  check(
    "the reader is told the new size, once",
    size.length === 1 && size[0].cols === 66 && size[0].rows === 66,
    JSON.stringify(size),
  );
  check("the owner's client gets no such frame", !mine.frames.some((f) => f.type === "size"));

  // 3. what must not be visible
  const ownerEvents = await c.events(c.owner);
  const readerEvents = await c.events(A);
  for (const id of hidden) {
    void c.gate(id, "Bash", { command: "echo hidden" });
    await until(async () => (await c.info(id))?.pendingPermissions === 1);
    const late = await c.events(A);
    check("a gate open before the stream is not in its snapshot", !late.raw().includes(id));
    late.close();
    const requestId = await openGate(c, id);
    await c.call("POST", `/api/sessions/${id}/permission`, c.owner, { requestId, decision: "deny" });
    for (const [what, url] of [["transcript", "transcript"], ["tools", "tools"]] as const) {
      const real = await c.call("GET", `/api/sessions/${id}/${url}`, A);
      const fake = await c.call("GET", `/api/sessions/no-such-id/${url}`, A);
      const owners = await c.call("GET", `/api/sessions/${id}/${url}`, c.owner);
      check(
        `${what} answers as for an unknown id`,
        real.status === 404 && real.raw.replace(id, "no-such-id") === fake.raw && owners.status === 200,
        real.raw.slice(0, 80),
      );
    }
    const socket = await c.attach(id, A);
    const unknownSocket = await c.attach("no-such-id", A);
    check(
      "attach answers as for an unknown id",
      Boolean(socket.refused()?.startsWith("404")) && socket.refused() === unknownSocket.refused(),
      socket.refused() ?? "it opened",
    );
    // Killed with a gate open: the resolution comes after it left the registry.
    void c.gate(id, "Bash", { command: "echo dangling" });
    await until(async () => (await c.info(id))?.pendingPermissions === 1);
    const list = await c.call("GET", "/api/sessions", A);
    check("it is not in the list", !list.raw.includes(id) && list.raw.includes(watched));
    await c.call("POST", `/api/sessions/${id}/kill`, c.owner);
    await until(() => ownerEvents.of("session-exit").some((e) => e.sessionId === id));
  }
  const types = (id: string) =>
    [...new Set(ownerEvents.seen.filter((e) => e.sessionId === id).map((e) => e.type))].sort();
  for (const id of hidden) {
    check(
      "the owner heard its gate, tool call and exit",
      types(id).join() === "gate-open,gate-resolved,session-exit,tool-call",
      types(id) as string[],
    );
    check("the reader's stream never names it", !readerEvents.raw().includes(id));
  }

  // 4. a gate, in full, and a run that ends
  const markers: string[] = [];
  const mark = (tool: string, part: string): string => {
    const m = `MARK-${tool}-${part}-${crypto.randomBytes(4).toString("hex")}`;
    markers.push(m);
    return m;
  };
  const doomed = await c.spawn({ ticket: "DRY-2" });
  const doomedMine = await c.attach(doomed, c.owner);
  const doomedTheirs = await c.attach(doomed, A);
  const pad = "x".repeat(90);
  void c.gate(doomed, "Bash", { command: `echo ${pad} ${mark("Bash", "far")}`, description: mark("Bash", "deep") });
  void c.gate(doomed, "WebFetch", { url: `https://example.com/${pad}${mark("WebFetch", "far")}`, prompt: mark("WebFetch", "deep") });
  void c.gate(doomed, "Write", { file_path: `/tmp/${pad}${mark("Write", "far")}`, content: mark("Write", "deep") });
  await until(() => readerEvents.of("gate-open").filter((e) => e.sessionId === doomed).length === 3);
  const holds = (raw: string): string[] => markers.filter((m) => !raw.includes(m));
  await until(() => holds(doomedTheirs.raw()).length === 0);
  check("the reader's terminal carries the whole input of a gate", holds(doomedTheirs.raw()).length === 0, holds(doomedTheirs.raw()));
  check("so does its event stream", holds(readerEvents.raw()).length === 0, holds(readerEvents.raw()));
  check("and the owner's, as before", holds(doomedMine.raw() ).length === 0 && holds(ownerEvents.raw()).length === 0);
  const lateReader = await c.events(A);
  check("and the snapshot of a stream opened later", holds(lateReader.raw()).length === 0);
  lateReader.close();
  await c.call("POST", `/api/sessions/${doomed}/kill`, c.owner);
  const exit = await until(() => readerEvents.of("session-exit").find((e) => e.sessionId === doomed));
  check("a killed run ends with `stopped`", exit?.endReason === "stopped", JSON.stringify(exit ?? {}));
  const resolved = readerEvents.of("gate-resolved").filter((e) => e.sessionId === doomed);
  check("its open gates are resolved for the reader", resolved.length === 3, resolved.length);
  check(
    "each event type a reader needs has arrived",
    ["gate-snapshot", "gate-open", "gate-resolved", "tool-call", "session-exit"].every(
      (t) => readerEvents.of(t).length > 0,
    ),
  );

  // 5. the list
  const finished = await c.spawn({ ticket: "DRY-3", command: "sh", args: ["-c", "exit 0"] });
  const failed = await c.spawn({ ticket: "DRY-3", command: "sh", args: ["-c", "echo last words; exit 3"] });
  await until(async () => (await c.list()).filter((s) => s.status === "exited").length >= 2);
  const raw = await c.call("GET", "/api/sessions", A);
  const rows = (raw.json as unknown as { sessions: Record<string, unknown>[] }).sessions;
  const ending = (id: string) => rows.find((r) => r.id === id)?.endReason;
  check("a finished run says so", ending(finished) === "finished", String(ending(finished)));
  check("a failed run says so", ending(failed) === "failed", String(ending(failed)));
  check("a live run has no ending", rows.some((r) => r.id === watched && !("endReason" in r)));
  check("a killed run is gone", !rows.some((r) => r.id === doomed));
  const extraFields = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((k) => !FIELDS.includes(k));
  check("only the named fields are sent", extraFields.length === 0, extraFields);
  const ownerRaw = (await c.call("GET", "/api/sessions", c.owner)).raw;
  check(
    "args and cwd are not in it, though the owner has both",
    ["ARGS-MARKER", "cwd-marker"].every((m) => !raw.raw.includes(m) && ownerRaw.includes(m)),
  );
  const [ownRow, readRow] = [await c.info(watched), rows.find((r) => r.id === watched)];
  const differs = FIELDS.filter(
    (f) => f !== "endReason" && JSON.stringify(ownRow?.[f as keyof SessionInfo]) !== JSON.stringify(readRow?.[f]),
  );
  check("the fields it has match the owner's", differs.length === 0, differs);
  for (const url of ["transcript", "tools"]) {
    const [a, b] = await Promise.all(
      [A, c.owner].map((t) => c.call("GET", `/api/sessions/${watched}/${url}`, t)),
    );
    const steady = (s: string): string => s.replace(/"serverNow":\d+/, "");
    check(`${url} is what the owner gets`, a.status === 200 && steady(a.raw) === steady(b.raw));
  }

  // 6. somebody else's private run
  if (mode.auth === "multi") {
    const made = await c.call("POST", "/api/users", c.owner, { name: "colleague", password: PASSWORD });
    if (made.status !== 201 && made.status !== 400) throw new Error(`no second account: ${made.raw}`);
    const other = await login("colleague");
    const theirRun = await c.spawn({ ticket: "DRY-4", visibility: "private" }, other);
    check("the first account can't see a colleague's private run", !(await c.info(theirRun)));
    check("a reader can", (await c.list(A)).some((s) => s.id === theirRun));
    const t = await c.attach(theirRun, A);
    check("and attaches to it", t.open(), t.refused() ?? "");
    void c.gate(theirRun, "Bash", { command: "echo theirs" });
    const g = await until(() => readerEvents.of("gate-open").find((e) => e.sessionId === theirRun));
    check("and follows it", Boolean(g));
    t.ws.terminate();
    await c.call("POST", `/api/sessions/${theirRun}/kill`, other);
  }

  // 7. a reader that stops reading
  await backlog(c, A);

  // 8. an oversized frame
  const loud = await c.attach(watched, A);
  loud.ws.send(JSON.stringify({ type: "input", data: "y".repeat(5 * 1024) }));
  await until(() => loud.closed() !== undefined);
  check("a frame over 4 KiB closes that reader with 1009", loud.closed() === 1009, loud.closed() ?? "still open");
  check("and nobody else", mine.open() && theirs.open());

  // 9. credentials that must not work, and must not be taken for the owner
  const revokedOne = await issue(port, "third");
  const thirdWorked = (await c.call("GET", "/api/sessions", revokedOne)).status;
  await script(port, ["revoke", "third", "--audience", "read"]);
  const refusedEverywhere = async (name: string, headers: Headers, query = ""): Promise<void> => {
    const statuses = [
      (await c.call("GET", `/api/sessions${query}`, undefined, undefined, headers)).status,
      (await c.call("GET", `/api/events${query}`, undefined, undefined, headers)).status,
      (await c.call("POST", `/api/sessions${query}`, undefined, body, headers)).status,
      (await c.call("POST", `/hook/activity${query}`, undefined, {}, { ...c.hookHeaders(watched), ...headers })).status,
    ];
    check(`${name}: 401`, statuses.every((s) => s === 401), statuses.join());
  };
  check("(the third token worked until it was revoked)", thirdWorked === 200, thirdWorked);
  await refusedEverywhere("a revoked token", bearer(revokedOne));
  await refusedEverywhere("a made-up token", bearer("ddread_nonsense"));
  await refusedEverywhere("an answer token nobody issued", bearer(`ddanswer_${"a".repeat(43)}`));
  await refusedEverywhere("a live token with no scheme", { Authorization: A });
  await refusedEverywhere("a live token under another scheme", { Authorization: `Basic ${A}` });
  await refusedEverywhere("a live token with something after it", { Authorization: `Bearer ${A} x` });
  for (const [what, token] of [["live", A], ["revoked", revokedOne]] as const) {
    await refusedEverywhere(`a ${what} token in the URL`, {}, `?token=${token}`);
    await refusedEverywhere(`a ${what} token in the URL beside the owner's`, bearer(c.owner), `?token=${token}`);
    const t = await c.attach(watched, undefined, `?token=${token}`);
    check(`a ${what} token in an attach URL: 401`, t.refused()?.startsWith("401") ?? false, t.refused() ?? "it opened");
  }
  const badSocket = await c.attach(watched, revokedOne);
  check("a revoked token can't attach: 401", badSocket.refused()?.startsWith("401") ?? false, badSocket.refused() ?? "it opened");
  check("none of those spawned anything", !fs.existsSync(`${VERIFY}/spawned`));
  // Malformed, then put back: every token is refused while nobody can read it.
  const good = fs.readFileSync(tokenFile(port), "utf8");
  fs.writeFileSync(tokenFile(port), good.slice(0, -20));
  check("a file it can't read refuses every token", (await c.call("GET", "/api/sessions", B)).status === 401);
  // Held until the daemon's own recheck has met it. Put back sooner, whether that
  // recheck landed in between was luck, and part 10 found its reader gone (DRY-160).
  await until(() => theirs.closed() !== undefined && readerEvents.ended(), REVOKED_WITHIN_MS + 3_000);
  check("and closes a connected reader with 4401", theirs.closed() === 4401, theirs.closed() ?? "still open");
  check("and ends its event stream", readerEvents.ended());
  check("but leaves the owner connected", mine.open() && !ownerEvents.ended());
  fs.writeFileSync(tokenFile(port), good.replace('"audience": "read"', '"audience": "wider"'));
  check("a kind it doesn't know is refused", (await c.call("GET", "/api/sessions", A)).status === 401);
  fs.writeFileSync(tokenFile(port), good);
  check("and all is well once it is put back", (await c.call("GET", "/api/sessions", A)).status === 200);

  // 10. taking a token back while it is connected
  const firstEvents = await c.events(A);
  const firstTerminal = await c.attach(watched, A);
  const secondEvents = await c.events(B);
  const secondTerminal = await c.attach(watched, B);
  const connected = [firstTerminal, secondTerminal].every((t) => t.open()) && ![firstEvents, secondEvents].some((e) => e.ended());
  check("(all of them are connected)", connected);
  await script(port, ["revoke", "switchyard", "--audience", "read"]);
  const revokedAt = Date.now();
  const nextRequest = await c.call("GET", "/api/sessions", A);
  check("its next request is a 401", nextRequest.status === 401, nextRequest.status);
  await until(() => firstTerminal.closed() !== undefined && firstEvents.ended(), REVOKED_WITHIN_MS + 3_000);
  const took = Date.now() - revokedAt;
  check("its terminal closes with 4401", firstTerminal.closed() === 4401, firstTerminal.closed() ?? "still open");
  check("its event stream ends", firstEvents.ended());
  check(`both within ${REVOKED_WITHIN_MS / 1000} seconds`, took <= REVOKED_WITHIN_MS, `${took}ms`);
  check(
    "the other reader and the owner stay connected",
    secondTerminal.open() && !secondEvents.ended() && mine.open() && !ownerEvents.ended(),
  );
  mine.ws.send(JSON.stringify({ type: "input", data: "STILL-HERE" }));
  check(
    "and still get output",
    Boolean(await until(() => outputOf(secondTerminal).includes("STILL-HERE") && outputOf(mine).includes("STILL-HERE"))),
  );

  // An expiry, which changes nothing on disk when it passes. Far enough out that
  // the sweep has already seen this write.
  const expiresAt = Date.now() + 6_000;
  const parsed = JSON.parse(fs.readFileSync(tokenFile(port), "utf8")) as {
    tokens: { name: string; expiresAt: number | null }[];
  };
  for (const t of parsed.tokens) if (t.name === "second") t.expiresAt = expiresAt;
  fs.writeFileSync(tokenFile(port), JSON.stringify(parsed));
  await sleep(4_500);
  check("a token still works before its expiry", secondTerminal.open() && (await c.call("GET", "/api/sessions", B)).status === 200);
  await until(() => secondTerminal.closed() !== undefined && secondEvents.ended(), 1_500 + REVOKED_WITHIN_MS + 3_000);
  const late = Date.now() - expiresAt;
  check("and is closed with 4401 after it", secondTerminal.closed() === 4401 && secondEvents.ended(), secondTerminal.closed() ?? "still open");
  check(`within ${REVOKED_WITHIN_MS / 1000} seconds`, late > 0 && late <= REVOKED_WITHIN_MS, `${late}ms`);
  check("its next request is a 401", (await c.call("GET", "/api/sessions", B)).status === 401);
  check("and it is no longer named", (await watchers()) === "[]", (await watchers()) ?? "");
  check("the owner is untouched", mine.open() && (await c.call("GET", "/api/sessions", c.owner)).status === 200);

  if (mode.auth === "off") {
    check("the log says a token protects nothing with auth off", daemonLog().includes("protect nothing"));
  }
  ownerEvents.close();
  mine.ws.terminate();
  for (const s of await c.list()) await c.call("POST", `/api/sessions/${s.id}/kill`, c.owner);
  await stop(daemon);
}

async function backlog(c: Client, token: string): Promise<void> {
  // In paced megabytes: flat out, the supervisor drops the DAEMON for not keeping
  // up (its own backlog limit), and every client loses output alike.
  const FLOOD = 40 * 1000 * 1000;
  const flood = await c.spawn({
    ticket: "DRY-5",
    command: "sh",
    args: [
      "-c",
      "read go; for i in $(seq 40); do head -c 1000000 /dev/zero | tr '\\0' a; sleep 0.05; done; sleep 600",
    ],
  });
  const fast = await c.attach(flood, c.owner);
  const alsoFast = await c.attach(flood, token);
  const stalled = await c.attach(flood, token, "", true);
  fast.ws.send(JSON.stringify({ type: "input", data: "go\n" }));
  await until(() => fast.bytes() >= FLOOD && alsoFast.bytes() >= FLOOD, 20_000);
  check("the owner still gets every byte", fast.bytes() >= FLOOD, `${fast.bytes()} of ${FLOOD}`);
  check("so does a reader that keeps up", alsoFast.open() && alsoFast.bytes() >= FLOOD, alsoFast.bytes());
  stalled.ws.resume();
  await until(() => stalled.closed() !== undefined, 5_000);
  check("a stalled reader's terminal closes with 1013", stalled.closed() === 1013, stalled.closed() ?? "still open");
  check("having been sent only a part", stalled.bytes() < FLOOD / 2, stalled.bytes());
  await c.call("POST", `/api/sessions/${flood}/kill`, c.owner);

  // A full ring of ESC: one byte, six characters of JSON.
  const dense = await c.spawn({
    ticket: "DRY-5",
    command: "sh",
    args: ["-c", `head -c ${RING_BYTES} /dev/zero | tr '\\0' '\\033'; exec cat`],
  });
  const owner = await c.attach(dense, c.owner);
  await until(async () => {
    const t = await c.attach(dense, c.owner);
    const length = ((t.frames.find((f) => f.type === "replay")?.data as string) ?? "").length;
    t.ws.terminate();
    return length > RING_BYTES * 0.9;
  }, 20_000);
  // Not reading while the output that would trip the limit is sent.
  const slow = await c.attach(dense, token, "", true);
  owner.ws.send(JSON.stringify({ type: "input", data: "AFTER-REPLAY\n" }));
  await until(() => outputOf(owner).includes("AFTER-REPLAY"));
  await sleep(300);
  slow.ws.resume();
  await until(() => slow.bytes() > 0 || slow.closed() !== undefined, 10_000);
  const replay = JSON.stringify(slow.frames.find((f) => f.type === "replay") ?? "").length;
  check("a replay far over the limit arrives whole", replay > 2 * BACKLOG_BYTES, `${replay} bytes`);
  check("then live output, on a socket left open", outputOf(slow).includes("AFTER-REPLAY") && slow.open(), slow.closed() ?? "open");
  slow.ws.terminate();
  owner.ws.terminate();
  await c.call("POST", `/api/sessions/${dense}/kill`, c.owner);

  // Events: gates are the only frames big enough to do it with.
  const chatty = await c.spawn({ ticket: "DRY-5" });
  const good = await c.events(token);
  let ended = false;
  const lagging = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: c.port, path: "/api/events", headers: bearer(token) }, resolve)
      .on("error", reject);
  });
  lagging.on("error", () => (ended = true));
  lagging.on("close", () => (ended = true));
  // One at a time: three at once is over the limit for any reader, however quick.
  const GATES = 14;
  let got = 0;
  for (let i = 1; i <= GATES && got === i - 1; i++) {
    void c.gate(chatty, "Write", { file_path: "/tmp/big", content: "z".repeat(2 * 1024 * 1024) });
    await until(() => good.of("gate-open").filter((e) => e.sessionId === chatty).length === i);
    got = good.of("gate-open").filter((e) => e.sessionId === chatty).length;
  }
  check("an events reader that keeps up gets every gate", got === GATES && !good.ended(), got);
  lagging.resume();
  await until(() => ended, 5_000);
  check("one that stalls is ended", ended);
  good.close();
  lagging.destroy();
  await c.call("POST", `/api/sessions/${chatty}/kill`, c.owner);
}

/** A route nobody told reader.ts about, in a copy of the daemon. */
async function madeUpRoute(port: number): Promise<void> {
  inRun("made-up route");
  console.log("\n=== a made-up route ===");
  const copy = `${VERIFY}/copy`;
  fs.mkdirSync(`${copy}/daemon`, { recursive: true });
  fs.cpSync(path.join(ROOT, "daemon/src"), `${copy}/daemon/src`, { recursive: true });
  for (const f of ["package.json", "tsconfig.json"]) {
    fs.copyFileSync(path.join(REPO, "daemon", f), `${copy}/daemon/${f}`);
  }
  fs.symlinkSync(path.join(REPO, "node_modules"), `${copy}/node_modules`);
  fs.symlinkSync(path.join(REPO, "daemon/node_modules"), `${copy}/daemon/node_modules`);
  const file = `${copy}/daemon/src/server.ts`;
  const source = fs.readFileSync(file, "utf8");
  const anchor = "    // --- Tracker API (DRY-10) ---\n";
  if (source.split(anchor).length !== 2) throw new Error("rig not usable: the anchor has moved");
  fs.writeFileSync(
    file,
    source.replace(
      anchor,
      `    if (pathname === "/api/made-up") return send(res, 200, { made: "up" });\n${anchor}`,
    ),
  );
  const daemon = await start(copy, port, {});
  const c = new Client(port, undefined);
  const token = await issue(port, "switchyard");
  const owner = await c.call("GET", "/api/made-up");
  const reader = await c.call("GET", "/api/made-up", token);
  check("it answers the owner", owner.status === 200, owner.status);
  check("and refuses a reader", reader.status === 403, reader.status);
  check("and the route list picks it up", routesOf(copy).routes.some((r) => r.path === "/api/made-up"));
  await stop(daemon);
}

/** The host script's own refusals, which need no daemon. */
async function issuing(port: number): Promise<void> {
  inRun("script");
  console.log("\n=== the script ===");
  const refused = async (name: string, args: string[], says: RegExp): Promise<void> => {
    const r = await script(port, args);
    check(name, r.code === 1 && r.out === "" && says.test(r.err), r.err.trim().split("\n")[0]);
  };
  await refused("a past expiry", ["issue", "x", "--expires", "2020-01-01"], /already over/);
  await refused("a date that does not exist", ["issue", "x", "--expires", "2099-02-30"], /there is no/);
  await refused("a bad name", ["issue", "Not A Name"], /a name is/);
  await refused("another kind of token", ["issue", "x", "--audience", "wider"], /read or answer/);
  await refused("revoking what isn't there", ["revoke", "x", "--audience", "read"], /has no/);
  check("none of that wrote a file", !fs.existsSync(tokenFile(port)));

  // util-linux `script` gives it a terminal to be careful about.
  const onTty = (extra: string) =>
    new Promise<string>((resolve) => {
      const cmd = `node --import tsx ${path.join(REPO, "scripts/access-token.mts")} issue tty ${extra}`;
      const child = spawnChild("script", ["-qec", cmd, "/dev/null"], {
        cwd: path.join(REPO, "daemon"),
        env: env(port, {}),
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("close", () => resolve(out));
    });
  const careful = await onTty("");
  check("on a terminal it refuses", /add --show/.test(careful) && !careful.includes("ddread_"));
  check("and issues nothing", !fs.existsSync(tokenFile(port)));
  check("--show prints it there", (await onTty("--show")).includes("ddread_"));

  const preserved = { name: "later", audience: "wider", sha256: "0".repeat(64), createdAt: 1, expiresAt: null };
  fs.writeFileSync(tokenFile(port), JSON.stringify({ version: 1, tokens: [preserved] }));
  await issue(port, "later");
  await script(port, ["revoke", "later", "--audience", "read"]);
  const left = JSON.parse(fs.readFileSync(tokenFile(port), "utf8")) as { tokens: unknown[] };
  check("a kind it doesn't know survives an issue and a revoke", JSON.stringify(left.tokens) === JSON.stringify([preserved]));
}

let ran = 0;
try {
  if (!ONLY || ONLY.includes("script")) {
    await issuing(PORT + 2);
    await madeUpRoute(PORT + 1);
  }
  for (const mode of MODES) {
    if (ONLY && !ONLY.includes(mode.label)) continue;
    if (mode.db && !DATABASE_URL) {
      skip(mode.label, "DRY106_DATABASE_URL is not set");
      continue;
    }
    fs.rmSync(tokenFile(PORT), { force: true });
    fs.rmSync(`${VERIFY}/spawned`, { force: true });
    await run(mode, PORT);
    ran++;
  }
  inRun("log");
  const log = daemonLog();
  const leaked = issued.filter(
    (t) => log.includes(t) || log.includes(crypto.createHash("sha256").update(t).digest("hex")),
  );
  check("no token and no hash is in the daemon log", issued.length > 0 && leaked.length === 0, leaked.length);
  if (ran > 0) {
    check("which does name the consumer", /reader attached.*switchyard/.test(log));
  }
} catch (err) {
  tally.failures++;
  console.log(`  FAIL  the run stopped early — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  for (const child of daemons) await stop(child);
  reap();
  if (tally.failures === 0) fs.rmSync(VERIFY, { recursive: true, force: true });
  else console.log(`\nkept ${VERIFY}`);
}
console.log(`\n${tally.passes} passed, ${tally.failures} FAILED, ${tally.skipped} skipped`);
process.exit(tally.failures ? 1 : 0);
