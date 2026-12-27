// What an answer token may do (DRY-109): approve or deny one gate that is
// waiting now, on a ticketed unattended run, and nothing else.
//
// Its holder is another service answering for a person it names. This daemon
// cannot check that name, so it writes it down beside the consumer's own and
// never treats it as an identity. As in reader.ts there is no `Identity` here:
// `ownedBy` is true of everybody with auth off or one account.
import type * as http from "node:http";
import type { AccessTokens, Answerer } from "./auth/access-tokens.js";
import type { RefusalLog } from "./auth/refusal-log.js";
import { describe, log } from "./log.js";
import type { SessionManager } from "./manager.js";
import type { PermissionDecision } from "./protocol.js";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_REASON = 1000;
const MAX_PERSON_ID = 128;
const MAX_PERSON_NAME = 64;

const REFUSED = "this token can only answer a waiting gate";
const NOT_UNATTENDED =
  "this token can only answer for an unattended run; this one has to be answered in Drydock";

/** Control characters, and the two line breaks that are not among them. */
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

const FIELDS = new Set(["requestId", "decision", "reason", "answeredBy"]);
const PERSON_FIELDS = new Set(["id", "name"]);

type Send = (res: http.ServerResponse, status: number, body: unknown) => void;

interface Answer {
  requestId: string;
  decision: PermissionDecision;
  /** Undefined when none was given, blank included. */
  reason?: string;
  person: { id: string; name: string };
}

/** A body that will not do. `why` goes in the log, so it never quotes the body. */
class BadAnswer extends Error {
  constructor(
    message: string,
    readonly why: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const bad = (field: string, rule: string): never => {
  throw new BadAnswer(`${field} ${rule}`, `bad ${field}`);
};

function onlyFields(value: object, allowed: Set<string>, prefix = ""): void {
  for (const key of Object.keys(value)) {
    if (allowed.has(key)) continue;
    const named = JSON.stringify((prefix + key).slice(0, 64));
    throw new BadAnswer(`unknown field ${named}`, "unknown field");
  }
}

function personField(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) return bad(field, "is required");
  if (value.length > max) return bad(field, `is over ${max} characters`);
  if (UNPRINTABLE.test(value)) return bad(field, "has a control character in it");
  return value;
}

/** The answer in this body, or a throw that names the field that is wrong. */
function parseAnswer(text: string): Answer {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Not the parser's own message, which quotes the text it choked on.
    throw new BadAnswer("invalid JSON body", "invalid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new BadAnswer("body must be a JSON object", "not an object");
  }
  // Refused whatever its value, `false` included. It approves a tool for the
  // rest of the run, and a caller that sends it has to learn it does nothing
  // here rather than believe that it worked.
  if (Object.hasOwn(body, "always")) bad("always", "is not allowed: this token answers one gate");
  onlyFields(body, FIELDS);

  const { requestId, decision, reason, answeredBy } = body as Record<string, unknown>;
  if (!answeredBy || typeof answeredBy !== "object" || Array.isArray(answeredBy)) {
    return bad("answeredBy", "is required: { id, name } of the person who answered");
  }
  onlyFields(answeredBy, PERSON_FIELDS, "answeredBy.");
  const { id, name } = answeredBy as Record<string, unknown>;
  const person = {
    id: personField(id, "answeredBy.id", MAX_PERSON_ID),
    name: personField(name, "answeredBy.name", MAX_PERSON_NAME),
  };
  if (decision !== "allow" && decision !== "deny") {
    return bad("decision", "must be 'allow' or 'deny'");
  }
  if (typeof requestId !== "string") return bad("requestId", "must be a string");
  if (reason !== undefined) {
    if (typeof reason !== "string") return bad("reason", "must be a string");
    if (reason.length > MAX_REASON) return bad("reason", `is over ${MAX_REASON} characters`);
    if (UNPRINTABLE.test(reason)) return bad("reason", "has a control character in it");
  }
  return { requestId, decision, reason: reason?.trim() ? reason : undefined, person };
}

/** A body that arrived whole, or word that it was over the limit. */
type Body = { text: string } | { tooLarge: true };

/**
 * The body, or null when the caller went away before sending all of it. An
 * oversized one is read to its end and dropped as it arrives:
 * stopping early resets the connection, and the caller never sees the 413.
 */
export function readBody(req: http.IncomingMessage): Promise<Body | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total <= MAX_BODY_BYTES) chunks.push(chunk);
      else chunks.length = 0;
    });
    req.on("end", () => {
      const tooLarge = total > MAX_BODY_BYTES;
      resolve(tooLarge ? { tooLarge } : { text: Buffer.concat(chunks).toString("utf8") });
    });
    // Half an answer is not an answer. After 'end' these change nothing.
    req.on("error", () => resolve(null));
    req.on("close", () => resolve(null));
  });
}

export class Answers {
  constructor(
    private readonly manager: SessionManager,
    private readonly tokens: AccessTokens,
    private readonly refusals: RefusalLog,
    private readonly send: Send,
    /** What a token that no longer works is told, the same words everywhere. */
    private readonly badToken: string,
  ) {}

  /** Answers the request in full, whatever it asks for. */
  route(
    caller: Answerer,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): void {
    const match = pathname.match(/^\/api\/sessions\/([^/]+)\/permission$/);
    if (!match || req.method !== "POST") {
      this.refusals.note(caller, req.method, pathname, 403);
      return this.send(res, 403, { error: REFUSED });
    }
    void readBody(req)
      .then((body) => {
        if (body !== null) this.answer(caller, match[1], body, res, pathname);
      })
      .catch((err: unknown) => {
        log.error("answering a gate failed", { session: match[1], ...describe(err) });
        if (!res.headersSent) this.send(res, 500, { error: "could not answer" });
      });
  }

  /**
   * SYNCHRONOUS, and every check is in here rather than before the body was
   * read. A caller can hold a body half-sent for as long as it likes, and in
   * that time its token can be revoked and the run taken over or killed. An
   * `await` anywhere between the first line and the last brings that gap back.
   */
  private answer(
    caller: Answerer,
    id: string,
    body: Body,
    res: http.ServerResponse,
    pathname: string,
  ): void {
    const refuse = (status: number, reply: object, why: string): void => {
      this.refusals.note(caller, "POST", pathname, status, why);
      this.send(res, status, reply);
    };

    this.tokens.refresh();
    if (!this.tokens.stillLive(caller)) {
      return refuse(401, { error: this.badToken }, "token revoked or expired");
    }
    const session = this.manager.get(id);
    if (!session?.answerable) {
      // The words an unknown id gets, so nothing says which of these it was.
      return refuse(404, { error: `unknown session ${id}` }, "no such session for this token");
    }

    let answer: Answer;
    try {
      if ("tooLarge" in body) {
        throw new BadAnswer(`body is over ${MAX_BODY_BYTES} bytes`, "body too large", 413);
      }
      answer = parseAnswer(body.text);
    } catch (err) {
      if (!(err instanceof BadAnswer)) throw err;
      return refuse(err.status, { error: err.message }, err.why);
    }
    const { requestId, decision, reason, person } = answer;

    const gate = session.pendingGates().find((g) => g.requestId === requestId);
    if (!gate) return refuse(409, { ok: false }, "gate already gone");
    // After the gate, so one that is gone says so on every kind of session.
    // Somebody took this run over, or started it themselves: they are sitting in
    // front of it, and nobody answers it from under them.
    if (!session.isAutonomous) return refuse(403, { error: NOT_UNATTENDED }, "not unattended");

    const verb = decision === "allow" ? "Approved" : "Denied";
    // Always a reason: the hook fills a missing one in with "in Drydock".
    session.resolvePermission(
      requestId,
      decision,
      reason ?? `${verb} by ${person.name} through ${caller.consumer}`,
    );
    log.info("gate answered — the person is as named by the consumer", {
      id: session.id,
      ticket: session.ticket,
      tool: gate.tool,
      requestId,
      decision,
      personId: person.id,
      personName: person.name,
      consumer: caller.consumer,
      // Its length only: the text is somebody's prose, and for the agent.
      reasonChars: reason?.length ?? 0,
    });
    this.send(res, 200, { ok: true });
  }
}
