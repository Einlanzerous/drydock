// DRY-109: an answer token can approve or deny one waiting gate on a ticketed,
// unattended run, and do nothing else.
//
// Every claim is checked at the HOOK, not at the route: gates are raised as a
// spawned CLI raises them, and what counts is the decision that comes back there,
// because that is what an agent acts on. A 200 from the route proves nothing, and
// a refusal only counts if the gate is still open after it.
//
// RIG — access-rig.mts, the one read-token.mts uses; it starts its own daemons.
// Same throwaway Postgres, same DRY106_DATABASE_URL, ONLY and PORT:
//   (cd daemon && DRY106_DATABASE_URL=postgres://postgres:dry106@127.0.0.1:55416/postgres \
//     node --import tsx ../scripts/verify/answer-token.mts)
// Without the database the three Postgres runs SKIP, `multi` among them, and only
// `multi` has private runs. ONLY=owner is the part that must also pass on a
// daemon from before DRY-109, given as DAEMON_ROOT.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_ROOT=<a broken copy>; the README
// lists the copies and the measured counts.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import {
  bearer, check, type Client, CWD, DATABASE_URL, daemonLog, daemons, type Headers, inRun, issue,
  issued, METHODS, type Mode, MODES, ONLY, open, openGate, PASSWORD, PORT, reap, ROOT, routesOf,
  script, skip, sleep, state, stop, tally, tokenFile, until, VERIFY,
} from "./access-rig.mjs";

/** How many times two people answer at once. */
const RACES = 50;
const PERSON = { id: "ba9258e0-person", name: "magos" };
const ESC = String.fromCharCode(27);

interface Outcome {
  decision?: string;
  reason?: string;
}
interface Gate {
  sessionId: string;
  requestId: string;
  /** What the hook has been told; undefined while it waits. */
  outcome: () => Outcome | undefined;
  settled: Promise<Outcome>;
}

/** Raise a gate and wait until the daemon holds it. */
async function raise(c: Client, sessionId: string, command = "echo hi"): Promise<Gate> {
  let got: Outcome | undefined;
  const settled = c.gate(sessionId, "Bash", { command }).then((text) => {
    const hook = (JSON.parse(String(text ?? "{}")) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    }).hookSpecificOutput;
    got = { decision: hook?.permissionDecision, reason: hook?.permissionDecisionReason };
    return got;
  });
  const requestId = await until(() => openGate(c, sessionId));
  if (!requestId) throw new Error("rig not usable: the gate never opened");
  return { sessionId, requestId, outcome: () => got, settled };
}

const routeOf = (id: string): string => `/api/sessions/${id}/permission`;

const answer = (
  c: Client,
  token: string | undefined,
  gate: { sessionId: string; requestId: string },
  body: Record<string, unknown> = {},
) =>
  c.call("POST", routeOf(gate.sessionId), token, {
    requestId: gate.requestId,
    decision: "allow",
    answeredBy: PERSON,
    ...body,
  });

/** Is it still waiting, by the daemon's own account and by the hook's? */
async function stillOpen(c: Client, gate: Gate): Promise<boolean> {
  return gate.outcome() === undefined && (await openGate(c, gate.sessionId)) === gate.requestId;
}

/** Send half of an answer, do something, then send the rest. */
async function held(c: Client, token: string, gate: Gate, meanwhile: () => Promise<unknown>): Promise<number> {
  const body = JSON.stringify({ requestId: gate.requestId, decision: "allow", answeredBy: PERSON });
  const req = http.request({
    host: "127.0.0.1",
    port: c.port,
    method: "POST",
    path: routeOf(gate.sessionId),
    headers: { ...bearer(token), "Content-Type": "application/json", "Content-Length": body.length },
  });
  const status = new Promise<number>((resolve, reject) => {
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
  });
  req.write(body.slice(0, 40));
  // The daemon has to have looked at the token before anything changes.
  await sleep(250);
  await meanwhile();
  req.end(body.slice(40));
  return status;
}

/** The owner's use of the same route, which DRY-109 must not change. */
async function ownerUse(c: Client): Promise<void> {
  const id = await c.spawn({ ticket: "DRY-9" });
  const plain = await raise(c, id);
  const denied = await c.call("POST", routeOf(id), c.owner, {
    requestId: plain.requestId,
    decision: "deny",
    reason: "owner says no",
    // The owner's route has always ignored what it does not know.
    somethingElse: 1,
  });
  const told = await plain.settled;
  check(
    "the owner's deny and reason reach the hook",
    denied.status === 200 && told.decision === "deny" && told.reason === "owner says no",
    JSON.stringify(told),
  );
  const bare = await raise(c, id);
  await c.call("POST", routeOf(id), c.owner, { requestId: bare.requestId, decision: "allow" });
  check("without a reason it is still `Approved in Drydock`", (await bare.settled).reason === "Approved in Drydock");
  const always = await raise(c, id);
  const ok = await c.call("POST", routeOf(id), c.owner, {
    requestId: always.requestId,
    decision: "allow",
    always: true,
  });
  check("the owner's `always` answers the gate", ok.status === 200 && (await always.settled).decision === "allow");
  const next = JSON.parse(String(await c.gate(id, "Bash", { command: "echo next" }))) as {
    hookSpecificOutput?: { permissionDecision?: string };
  };
  check(
    "and the next call of that tool is let through without a gate",
    next.hookSpecificOutput?.permissionDecision === "allow",
  );
  const gone = await c.call("POST", routeOf(id), c.owner, { requestId: always.requestId, decision: "allow" });
  check("a second answer is a 409", gone.status === 409 && gone.raw === '{"ok":false}', gone.raw);
  await c.call("POST", `/api/sessions/${id}/kill`, c.owner);
}

// --- one posture, start to finish -------------------------------------------

async function run(mode: Mode, port: number): Promise<void> {
  const { daemon, c, login } = await open(mode, port);
  await ownerUse(c);

  // 0. issuing
  const READ = await issue(port, "switchyard");
  const first = await script(port, ["issue", "switchyard", "--audience", "answer"]);
  const ANSWER = first.out.trim();
  issued.push(ANSWER);
  check("one name can hold one of each", /^ddanswer_[\w-]{43}\n$/.test(first.out), first.err.split("\n")[0]);
  const again = await script(port, ["issue", "switchyard", "--audience", "answer"]);
  check("but not two that answer", again.code === 1 && again.out === "");
  const watching = (await c.call("GET", "/api/config", c.owner)).json.watchers;
  check("an answer token is not named among the watchers", JSON.stringify(watching) === '["switchyard"]');

  // The runs below are answerable, which in `multi` means started as shared.
  const visibility = mode.auth === "multi" ? "public" : undefined;
  const unattended = (over: Record<string, unknown> = {}) =>
    c.spawn({ ticket: "DRY-1", autonomous: true, acceptGates: true, visibility, ...over });
  const id = await unattended();

  // 1. every route
  const { routes, unknown } = routesOf(ROOT);
  check("every pathname in server.ts is accounted for", unknown.length === 0 && routes.length > 25, unknown);
  const target = await raise(c, id);
  const before = await state(c);
  const everything = {
    command: "sh", args: ["-c", `touch ${VERIFY}/spawned; sleep 60`], cwd: CWD, ticket: "DRY-1",
    requestId: target.requestId, decision: "allow", answeredBy: PERSON, name: "intruder",
    password: PASSWORD, current: PASSWORD, tool_name: "Bash", tool_input: { command: "x" },
    path: CWD, windows: [], autonomous: false,
  };
  const wrong: string[] = [];
  for (const route of routes) {
    for (const method of METHODS) {
      const sent = method === "GET" || method === "HEAD" ? undefined : everything;
      const status = await c
        .call(method, route.path.replace("{id}", id), ANSWER, sent, c.hookHeaders(id), 2_000)
        .then((res) => res.status, () => 0);
      const anyone =
        ["/healthz", "/readyz"].includes(route.path) || (method === "GET" && route.path === "/api/auth/info");
      // Its one route, given a body with more in it than an answer: a 400.
      const own = method === "POST" && route.path === "/api/sessions/{id}/permission";
      const want = anyone ? 200 : own ? 400 : 403;
      if (status !== want) wrong.push(`${method} ${route.path} → ${status || "no answer"}`);
    }
  }
  check("every other route is a 403", wrong.length === 0, wrong);
  const odd = await c.call("GET", "/api/nothing-here", ANSWER);
  check("and so is an unknown path", odd.status === 403, odd.raw);
  const gateRead = await c.call("GET", `/api/sessions/${id}/gates/${target.requestId}`, ANSWER);
  check("and reading one gate, the route that was dropped", gateRead.status === 403, gateRead.status);
  for (const where of [id, "x/y"]) {
    const socket = await c.attach(where, ANSWER);
    check(`a socket (${where === id ? "attach" : "any other"}) is a 403`, socket.refused()?.startsWith("403") ?? false, socket.refused() ?? "it opened");
  }
  check(
    "after all of it, nothing started, stopped or was answered",
    (await state(c)) === before && !fs.existsSync(`${VERIFY}/spawned`) && (await stillOpen(c, target)),
  );

  // 2. bodies that will not do, against that same gate
  const refusals: [string, Record<string, unknown>, RegExp][] = [
    ["`always: true`", { always: true }, /always/],
    ["`always: false`", { always: false }, /always/],
    ["`always: null`", { always: null }, /always/],
    ["`always` beside other mistakes", { always: true, answeredBy: undefined, x: 1 }, /always/],
    ["an unknown field", { allways: true }, /allways/],
    ["an unknown field on the person", { answeredBy: { ...PERSON, role: "admin" } }, /answeredBy\.role/],
    ["no answeredBy", { answeredBy: undefined }, /answeredBy/],
    ["a null answeredBy", { answeredBy: null }, /answeredBy/],
    ["answeredBy as text", { answeredBy: "magos" }, /answeredBy/],
    ["no id", { answeredBy: { name: "magos" } }, /answeredBy\.id/],
    ["no name", { answeredBy: { id: "1" } }, /answeredBy\.name/],
    ["a decision of `timeout`", { decision: "timeout" }, /decision/],
    ["no decision", { decision: undefined }, /decision/],
    ["a numeric requestId", { requestId: 7 }, /requestId/],
    ["a reason that is not text", { reason: 7 }, /reason/],
    ["a reason over 1,000 characters", { reason: "r".repeat(1001) }, /reason/],
    ["an escape character in the reason", { reason: `a${ESC}[2Jb` }, /reason/],
  ];
  for (const [field, max] of [["id", 128], ["name", 64]] as const) {
    const values: [string, string][] = [
      ["empty", ""],
      ["blank", "  "],
      ["too long", "p".repeat(max + 1)],
      ["with a line break", "a\nb"],
      ["with a Unicode line break", "a\u2028b"],
      ["with an escape character", `a${ESC}[31mb`],
      ["with a C1 control", "a\u009bb"],
    ];
    for (const [what, value] of values) {
      refusals.push([`an ${field} ${what}`, { answeredBy: { ...PERSON, [field]: value } }, new RegExp(`answeredBy\\.${field}`)]);
    }
  }
  const slipped: string[] = [];
  for (const [what, body, names] of refusals) {
    const res = await answer(c, ANSWER, target, body);
    if (res.status !== 400 || !names.test(String(res.json.error))) slipped.push(`${what} → ${res.status} ${res.raw.slice(0, 80)}`);
    else if (!(await stillOpen(c, target))) slipped.push(`${what} → 400, and the gate closed`);
  }
  check(`${refusals.length} bad answers: a 400 naming the field, gate left open`, slipped.length === 0, slipped);
  const raw = (text: string) =>
    fetch(`http://127.0.0.1:${port}${routeOf(id)}`, { method: "POST", headers: bearer(ANSWER), body: text }).then((r) => r.status);
  const shapes = await Promise.all(["", "null", "[]", "{", "too-large"].map(raw));
  check("a body that is no object is a 400", shapes.every((s) => s === 400), shapes.join());
  const big = await raw(JSON.stringify({ requestId: target.requestId, decision: "allow", answeredBy: PERSON, reason: "r".repeat(200 * 1024) }));
  check("a body over 16 KiB is a 413", big === 413, big);
  check("the gate is open after all of them", await stillOpen(c, target));

  // 3. answers
  const mark = `REASON-${crypto.randomBytes(4).toString("hex")}`;
  const ok = await answer(c, ANSWER, target, { decision: "allow", reason: mark });
  let told = await target.settled;
  check("an allow with a reason reaches the hook", ok.status === 200 && ok.raw === '{"ok":true}' && told.decision === "allow" && told.reason === mark, JSON.stringify(told));
  const used = await answer(c, ANSWER, target);
  check("answering it again is a 409", used.status === 409 && used.raw === '{"ok":false}', used.raw);
  const input = `INPUT-${crypto.randomBytes(4).toString("hex")}`;
  for (const [decision, reason, words] of [
    ["allow", undefined, "Approved by magos through switchyard"],
    ["deny", undefined, "Denied by magos through switchyard"],
    ["deny", "  ", "Denied by magos through switchyard"],
    ["deny", `no ${mark}`, `no ${mark}`],
  ] as const) {
    // Each of these is also a call of the same tool that an allow must not cover.
    const gate = await raise(c, id, `echo ${input}`);
    await answer(c, ANSWER, gate, { decision, reason });
    told = await gate.settled;
    check(`${decision} with ${reason === undefined ? "no" : reason.trim() ? "a" : "a blank"} reason: the hook hears it`, told.decision === decision && told.reason === words, JSON.stringify(told));
  }
  const longest = { id: "i".repeat(128), name: "n".repeat(64) };
  const limit = await raise(c, id);
  const atLimit = await answer(c, ANSWER, limit, { answeredBy: longest, reason: "r".repeat(1000) });
  check("everything at its limit is accepted", atLimit.status === 200, atLimit.raw);
  const calls = (await c.call("GET", `/api/sessions/${id}/tools`, c.owner)).json.calls as { state: string; decidedBy?: string }[];
  check("the tool history says a person decided", calls[0].state === "approved" && calls[0].decidedBy === "user", JSON.stringify(calls[0]));

  // 4. what it may not know about
  const never = { sessionId: "no-such-id", requestId: crypto.randomUUID() };
  const hidden: [string, string, string | undefined][] = [
    ["an unattended run with no ticket", await c.spawn({ autonomous: true, acceptGates: true, visibility }), c.owner],
    ["a workspace's zsh", await c.spawn({ command: "sh", args: [], companionOf: id, ticket: "DRY-1", visibility }), c.owner],
  ];
  if (mode.auth === "multi") {
    const made = await c.call("POST", "/api/users", c.owner, { name: "colleague", password: PASSWORD });
    if (made.status !== 201) throw new Error(`no second account: ${made.raw}`);
    const other = await login("colleague");
    const body = { ticket: "DRY-4", autonomous: true, acceptGates: true };
    hidden.push(["a private run", await c.spawn({ ...body, visibility: "private" }, other), other]);
    hidden.push(["a run nobody chose a visibility for", await c.spawn(body), c.owner]);
    const as = Object.assign(Object.create(Object.getPrototypeOf(c)) as Client, c, { owner: other });
    const shared = await raise(as, await c.spawn({ ...body, visibility: "public" }, other));
    const res = await answer(c, ANSWER, shared);
    check("a colleague's shared run can be answered", res.status === 200 && (await shared.settled).decision === "allow", res.raw);
  }
  for (const [what, hiddenId, owner] of hidden) {
    const as = Object.assign(Object.create(Object.getPrototypeOf(c)) as Client, c, { owner });
    const gate = await raise(as, hiddenId);
    const fake = await answer(c, ANSWER, never);
    const real = await answer(c, ANSWER, gate);
    check(
      `${what} answers as an unknown id does`,
      real.status === 404 && fake.status === 404 && real.raw.replace(hiddenId, never.sessionId) === fake.raw,
      real.raw,
    );
    const nonsense = await answer(c, ANSWER, gate, { always: true });
    check("before its body is judged", nonsense.status === 404, nonsense.status);
    check("and its gate stays open", await stillOpen(as, gate));
    const byOwner = await c.call("POST", routeOf(hiddenId), owner, { requestId: gate.requestId, decision: "deny" });
    check("its owner can answer it", byOwner.status === 200 && (await gate.settled).decision === "deny", byOwner.raw);
  }

  // 5. runs somebody is sitting in front of
  const supervised = await c.spawn({ ticket: "DRY-1", visibility });
  const theirs = await raise(c, supervised);
  const kept = await answer(c, ANSWER, theirs);
  check("a supervised session's gate is a 403 that says why", kept.status === 403 && /unattended/.test(kept.raw), kept.raw);
  check("and stays open", await stillOpen(c, theirs));
  await c.call("POST", routeOf(supervised), c.owner, { requestId: theirs.requestId, decision: "deny" });
  await theirs.settled;
  const past = await answer(c, ANSWER, theirs);
  check("once gone it is a 409 there too", past.status === 409, past.status);
  const taken = await unattended();
  const crossing = await raise(c, taken);
  const takeOver = (which: string) => c.call("POST", `/api/sessions/${which}/autonomy`, c.owner, { autonomous: false });
  await takeOver(taken);
  const late = await answer(c, ANSWER, crossing);
  check("a run taken over after its gate was raised: 403, still open", late.status === 403 && (await stillOpen(c, crossing)), late.raw);
  const finished = await unattended({ command: "sh", args: ["-c", "exit 0"] });
  await until(async () => (await c.info(finished))?.status === "exited");
  const over = await answer(c, ANSWER, { sessionId: finished, requestId: target.requestId });
  check("a run that ended by itself is a 409", over.status === 409, over.status);

  // 6. two people at once
  const tallyOf = { first: 0, second: 0 };
  const wrongRaces: string[] = [];
  for (let i = 0; i < RACES; i++) {
    const gate = await raise(c, id);
    // Alternately two answer tokens' answers, and one against a Drydock pane.
    const one = answer(c, ANSWER, gate, { decision: "allow" });
    const two =
      i % 2 === 0
        ? answer(c, ANSWER, gate, { decision: "deny" })
        : c.call("POST", routeOf(id), c.owner, { requestId: gate.requestId, decision: "deny" });
    const [a, b] = await Promise.all([one, two]);
    const heard = (await gate.settled).decision;
    const winner = a.status === 200 ? "allow" : "deny";
    tallyOf[winner === "allow" ? "first" : "second"]++;
    if ([a.status, b.status].sort().join() !== "200,409" || heard !== winner) wrongRaces.push(`${a.status}/${b.status}, hook heard ${heard}`);
  }
  check(`${RACES} races: one 200, one 409, and the hook hears the winner`, wrongRaces.length === 0, wrongRaces.length ? wrongRaces.slice(0, 5) : `${tallyOf.first} to ${tallyOf.second}`);
  // A pane answers over its socket, which has no status to look at.
  const pane = await c.attach(id, c.owner);
  const socketRaces: string[] = [];
  for (let i = 0; i < 10; i++) {
    const gate = await raise(c, id);
    pane.ws.send(JSON.stringify({ type: "permission", requestId: gate.requestId, decision: "deny" }));
    const mine = await answer(c, ANSWER, gate, { decision: "allow" });
    const heard = (await gate.settled).decision;
    if (heard !== (mine.status === 200 ? "allow" : "deny") || ![200, 409].includes(mine.status)) socketRaces.push(`${mine.status}, hook heard ${heard}`);
  }
  check("and against a pane's own socket", socketRaces.length === 0, socketRaces);
  pane.ws.terminate();

  // 7. things that change while the body is on its way
  const control = await raise(c, id);
  check("(an answer held half-sent works if nothing changes)", (await held(c, ANSWER, control, () => sleep(0))) === 200 && (await control.settled).decision === "allow");
  const extra = await issue(port, "third", "--audience", "answer");
  const g1 = await raise(c, id);
  const s1 = await held(c, extra, g1, () => script(port, ["revoke", "third", "--audience", "answer"]));
  check("token revoked meanwhile: 401, gate open", s1 === 401 && (await stillOpen(c, g1)), s1);
  const moved = await unattended();
  const g2 = await raise(c, moved);
  const s2 = await held(c, ANSWER, g2, () => takeOver(moved));
  check("run taken over meanwhile: 403, gate open", s2 === 403 && (await stillOpen(c, g2)), s2);
  const doomed = await unattended();
  const g3 = await raise(c, doomed);
  const s3 = await held(c, ANSWER, g3, () => c.call("POST", `/api/sessions/${doomed}/kill`, c.owner));
  check("run killed meanwhile: 404, and the hook never hears an allow", s3 === 404 && (await g3.settled).decision !== "allow", s3);
  // Gives up half way, and the daemon must not act on the half.
  await new Promise<void>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: routeOf(id), headers: { ...bearer(ANSWER), "Content-Length": 500 } });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    req.write(JSON.stringify({ requestId: g1.requestId, decision: "allow", answeredBy: PERSON }));
    setTimeout(() => req.destroy(), 200);
  });
  await sleep(200);
  check("a caller that hangs up before the end has answered nothing", await stillOpen(c, g1));

  // 8. credentials that must not work here
  const noTokens: [string, Headers, string][] = [
    ["a revoked token", bearer(extra), ""],
    ["a made-up token", bearer("ddanswer_nonsense"), ""],
    ["a live token with no scheme", { Authorization: ANSWER }, ""],
    ["a live token with something after it", { Authorization: `Bearer ${ANSWER} x` }, ""],
    ["a live token in the URL", {}, `?token=${ANSWER}`],
    ["a live token in the URL beside the owner's", bearer(c.owner), `?token=${ANSWER}`],
    // The prefix says what a token is for; relabelling one is not a way across.
    ["a read token relabelled", bearer(READ.replace("ddread_", "ddanswer_")), ""],
  ];
  const good = fs.readFileSync(tokenFile(port), "utf8");
  const edit = (change: (t: { name: string; audience: string; expiresAt: number | null }) => void): void => {
    const file = JSON.parse(good) as { tokens: { name: string; audience: string; expiresAt: number | null }[] };
    file.tokens.forEach(change);
    fs.writeFileSync(tokenFile(port), JSON.stringify(file));
  };
  const body = { requestId: g1.requestId, decision: "allow", answeredBy: PERSON };
  for (const [what, headers, query] of noTokens) {
    const res = await c.call("POST", routeOf(id) + query, undefined, body, headers);
    check(`${what}: 401, gate open`, res.status === 401 && (await stillOpen(c, g1)), res.status);
  }
  edit((t) => void (t.expiresAt = Date.now() - 1));
  const expired = await answer(c, ANSWER, g1);
  check("an expired token: 401, gate open", expired.status === 401 && (await stillOpen(c, g1)), expired.status);
  edit((t) => void (t.audience = "read"));
  const relisted = await answer(c, ANSWER, g1);
  check("a token on file as another kind: 401", relisted.status === 401 && (await stillOpen(c, g1)), relisted.status);
  fs.writeFileSync(tokenFile(port), good);

  // 9. the two kinds side by side
  const reader = await answer(c, READ, g1);
  check("a read token can't answer: 403, gate open", reader.status === 403 && (await stillOpen(c, g1)), reader.status);
  check("and still watches", (await c.call("GET", "/api/sessions", READ)).status === 200);
  check("an answer token can't list", (await c.call("GET", "/api/sessions", ANSWER)).status === 403);
  const stream = await c.events(ANSWER);
  check("or follow", stream.seen.length === 0 && stream.ended());
  await script(port, ["revoke", "switchyard", "--audience", "read"]);
  check("with the read token revoked", (await c.call("GET", "/api/sessions", READ)).status === 401);
  const alone = await answer(c, ANSWER, g1, { decision: "deny" });
  check("the answer token still answers", alone.status === 200 && (await g1.settled).decision === "deny", alone.raw);
  const second = await issue(port, "switchyard");
  await script(port, ["revoke", "switchyard", "--audience", "answer"]);
  const last = await raise(c, id);
  check("and the other way round", (await answer(c, ANSWER, last)).status === 401 && (await stillOpen(c, last)) && (await c.call("GET", "/api/sessions", second)).status === 200);

  // 10. the record
  const log = daemonLog();
  const line = log.split("\n").find((l) => l.includes("gate answered") && l.includes(target.requestId)) ?? "";
  const wants = [`id=${id}`, "ticket=DRY-1", "tool=Bash", "decision=allow", `personId=${PERSON.id}`, "personName=magos", "consumer=switchyard"];
  const missing = wants.filter((w) => !line.includes(` ${w}`));
  check("the log names the person, the consumer and what was answered", line !== "" && missing.length === 0, line ? missing : "no line");
  check("one line for one answer", log.split("\n").filter((l) => l.includes("gate answered") && l.includes(target.requestId)).length === 1);
  check("the reason is not in the log, nor is the input", !log.includes(mark) && !log.includes(input));
  check("a refused answer is logged with why", /access token refused.*status=400 why="bad always"/.test(log) && /status=409 why="gate already gone"/.test(log));
  check("no control character reached the log", !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028]/.test(log));

  for (const s of await c.list()) await c.call("POST", `/api/sessions/${s.id}/kill`, c.owner);
  await stop(daemon);
}

/** The host script's refusals, which need no daemon. */
async function issuing(port: number): Promise<void> {
  inRun("script");
  console.log("\n=== the script ===");
  for (const audience of ["read,answer", "both", "all", ""]) {
    const r = await script(port, ["issue", "x", "--audience", audience]);
    check(`--audience "${audience}" issues nothing`, r.code === 1 && r.out === "" && /No token does both/.test(r.err));
  }
  check("and writes no file", !fs.existsSync(tokenFile(port)));
  const twice = await script(port, ["issue", "x", "--audience", "read", "--audience", "answer"]);
  const onFile = JSON.parse(fs.readFileSync(tokenFile(port), "utf8")) as { tokens: { audience: string }[] };
  check("given twice it is one kind, not both", twice.out.startsWith("ddanswer_") && onFile.tokens.length === 1 && onFile.tokens[0].audience === "answer");
  const plain = await script(port, ["issue", "x"]);
  check("without one it is a read token", plain.out.startsWith("ddread_"));
}

let ran = 0;
try {
  if (!ONLY || ONLY.includes("script")) await issuing(PORT + 2);
  if (ONLY?.includes("owner")) {
    for (const mode of MODES.filter((m) => !m.db)) {
      const { daemon, c } = await open(mode, PORT);
      await ownerUse(c);
      await stop(daemon);
    }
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
  if (ran > 0) {
    inRun("log");
    const log = daemonLog();
    const hash = (t: string): string => crypto.createHash("sha256").update(t).digest("hex");
    check("no token and no hash is in the daemon log", issued.every((t) => !log.includes(t) && !log.includes(hash(t))));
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
