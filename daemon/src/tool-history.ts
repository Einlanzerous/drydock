// A session's recent tool calls (DRY-110).
//
// The rail's `activity` is one line that each call overwrites. This is the list
// behind it: tool, a short target, when, and how Drydock answered it. It is
// served to anyone who may SEE a session, which is why nothing here keeps a
// tool's input. A gate's input stays owner-only on the events stream; this is a
// summary, built by naming the little that may be shown rather than by trying to
// recognise everything that must not be.
import { createHash, randomUUID } from "node:crypto";
import type { ToolCall, ToolCallDecider, ToolCallState } from "./protocol.js";

/** How many calls a session keeps. The oldest settled one goes first. */
export const TOOL_HISTORY_CAP = 50;

const TARGET_MAX = 40;
const HIDDEN = "…";

/** What survives a daemon restart, beside the session index. Never input. */
export interface ToolHistoryFile {
  model?: string;
  /** The last permission mode the CLI reported, for the handoff (DRY-96). */
  reportedMode?: string;
  calls: ToolCall[];
  /** What presence needs back after a restart (DRY-107); see PtySession. */
  waitingOn?: WaitingOn;
  outcomeCommented?: boolean;
  /** The daemon closed this session itself, as this (DRY-140). */
  closedAs?: "finished" | "failed";
  closedReason?: string;
}

/** What a session that is not working is waiting for: an approval, or its next turn. */
export type WaitingOn = "permission" | "turn";

/**
 * The second line of defence, for the targets that are free text or a name the
 * agent chose. Over-masking costs a word on a card; under-masking publishes a
 * credential to every spectator, so it errs one way.
 */
const SECRET_SHAPES: RegExp[] = [
  // `Authorization: Bearer x`, `password=x`, `GH_TOKEN x`, `api-key: x` …
  /[\w-]*(?:authorization|bearer|token|secret|passw(?:or)?d|passwd|pwd|credential|api[_-]?key|private[_-]?key)[\w-]*["']?(?:\s*[=:]\s*|\s+)(?:(?:bearer|basic|token)\s+)?["']?[^\s"']+/gi,
  // user:password@host, with or without a scheme.
  /(?:[a-z][a-z0-9+.-]*:\/\/)?[^\s/:@]+:[^\s/@]+@\S*/gi,
  // Well-known credential prefixes and JWTs.
  /\b(?:sk-|sk_|ghp_|gho_|ghu_|ghs_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza|eyJ)[A-Za-z0-9_.-]{6,}/g,
  // UUIDs: a session key is one.
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
  // Long unbroken runs mixing letters and digits.
  /(?<![A-Za-z0-9+=])(?=[A-Za-z0-9+=]*[0-9])(?=[A-Za-z0-9+=]*[A-Za-z])[A-Za-z0-9+=]{16,}/g,
];

function clip(text: string): string {
  return text.length > TARGET_MAX ? `${text.slice(0, TARGET_MAX - 1)}${HIDDEN}` : text;
}

/** Mask before clipping: a cut can leave half a credential that no shape matches. */
function safeText(text: string): string | undefined {
  // Bounded before the shapes run over it: the text is the agent's, any length.
  let out = text.split("\n")[0].slice(0, 400).replace(/[\x00-\x1f\x7f]/g, " ").trim();
  // Query strings carry signatures and keys, and never help a card.
  out = out.replace(/\?\S+/g, "");
  for (const shape of SECRET_SHAPES) out = out.replace(shape, HIDDEN);
  out = out.trim();
  return out ? clip(out) : undefined;
}

/** Commands whose second word names what they do, not what they act on. */
const WITH_SUBCOMMAND = new Set([
  "apt", "bun", "bunx", "cargo", "docker", "gh", "git", "go", "kubectl", "make",
  "npm", "npx", "pip", "pnpm", "systemctl", "yarn",
]);

/**
 * A shell command cut down to its verb: `bun test`, `rm -rf …`, `curl -s …`.
 *
 * Arguments are where inline credentials live (`TOKEN=x cmd`, `-H
 * "Authorization: …"`, `sshpass -p x`, a URL with a password), and no mask
 * knows every shape of one. So arguments are not shown at all: the program, its
 * subcommand where it has one, and short or valueless flags.
 */
function commandTarget(command: string): string {
  let line = command.trim().split("\n")[0];
  // An agent prefixes half its commands with a `cd`, which says nothing.
  line = line.replace(/^cd\s+[^\s"'`$;&|]+\s*(?:&&|;)\s*/, "");
  const words = line.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
    // A quoted or substituted value may run over several words, and the next
    // "word" is then a piece of it.
    if (/["'`(\\]/.test(words[i])) return HIDDEN;
    i += 1;
  }
  const program = words[i];
  if (!program || !/^[A-Za-z0-9_.\/-]+$/.test(program)) return HIDDEN;
  const name = program.split("/").pop();
  if (!name) return HIDDEN;
  const shown = [safeText(name) ?? HIDDEN];
  i += 1;
  if (WITH_SUBCOMMAND.has(name) && /^[a-z][a-z-]{0,15}$/.test(words[i] ?? "")) {
    const sub = words[i];
    shown.push(sub);
    i += 1;
    if (sub === "run" && /^[a-z][a-z:-]{0,20}$/.test(words[i] ?? "")) shown.push(words[i++]);
  }
  while (i < words.length && /^(?:-[A-Za-z]{1,3}|--[a-z][a-z-]{0,20})$/.test(words[i])) {
    shown.push(words[i++]);
  }
  if (i < words.length || command.trim().includes("\n")) shown.push(HIDDEN);
  return clip(shown.join(" "));
}

/**
 * The few characters of a call that may be shown to a spectator, or nothing.
 *
 * An unknown tool gets no target: its input has a shape nobody here has read.
 */
export function toolTarget(tool: string, input: unknown): string | undefined {
  const arg = (key: string): string | undefined => {
    const v = (input as Record<string, unknown> | null | undefined)?.[key];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  switch (tool) {
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const file = arg("file_path") ?? arg("notebook_path") ?? arg("path");
      const base = file?.replace(/\/+$/, "").split("/").pop();
      return base ? safeText(base) : undefined;
    }
    case "Bash":
    case "Monitor": {
      const command = arg("command");
      return command ? commandTarget(command) : undefined;
    }
    // Grep, Glob and WebSearch show nothing: the pattern or query is as good as
    // the whole input, free text no shape mask can vouch for, and searching for
    // a leaked credential by value is an ordinary thing to do.
    case "WebFetch": {
      // The host alone. A webhook's secret is its path.
      try {
        return safeText(new URL(arg("url") ?? "").hostname);
      } catch {
        return undefined;
      }
    }
    case "Task":
    case "Agent": {
      const description = arg("description");
      return description ? safeText(description) : undefined;
    }
    default:
      return undefined;
  }
}

/** A name from a hook body, held to what a tool or model name can look like. */
function plainName(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:\/@\[\]-]{1,128}$/.test(value)
    ? value
    : undefined;
}

/**
 * The model a hook payload names, if it speaks for the session.
 *
 * A subagent's payload carries `agent_id` and ITS model, which is often a
 * cheaper one than the session runs.
 */
export function hookModel(body: unknown): string | undefined {
  const b = body as { model?: unknown; agent_id?: unknown } | null | undefined;
  return b?.agent_id ? undefined : plainName(b?.model);
}

const STATES = new Set<string>(["ungated", "waiting", "approved", "denied", "unanswered"]);

export class ToolHistory {
  /** Oldest first; served reversed. */
  private calls: ToolCall[] = [];
  /**
   * Calls a previous daemon left waiting. Their hook may POST again (hooks.ts
   * retries across a restart), and without a `tool_use_id` this is how the
   * second POST finds the first entry.
   */
  private readonly orphaned = new Set<string>();
  /**
   * A digest of each `ungated` call's input. An MCP call that goes on to prompt
   * is reported first and gated second, and the gate's payload has no
   * `tool_use_id` (DRY-113). In memory only, and never the input itself.
   */
  private readonly prints = new WeakMap<ToolCall, string>();

  /**
   * Take back what a previous daemon wrote down.
   *
   * Nothing stays `waiting`: the gate behind it died with that process, so no
   * one here can answer it. A hook that is still trying will put it back.
   */
  restore(saved: ToolHistoryFile): void {
    this.calls = saved.calls
      .filter((c) => typeof c?.id === "string" && typeof c.tool === "string" && STATES.has(c.state))
      .slice(-TOOL_HISTORY_CAP);
    for (const call of this.calls) {
      if (call.state !== "waiting") continue;
      call.state = "unanswered";
      this.orphaned.add(call.id);
    }
  }

  has(id: string): boolean {
    return this.calls.some((c) => c.id === id);
  }

  /** Oldest first, for disk. */
  entries(): ToolCall[] {
    return this.calls;
  }

  newestFirst(): ToolCall[] {
    return this.calls.map((c) => ({ ...c })).reverse();
  }

  /**
   * Add a call, or move the one already recorded under the same `tool_use_id`:
   * one tool call is one row however many times its hook asks.
   */
  record(
    tool: unknown,
    input: unknown,
    toolUseId: unknown,
    state: ToolCallState,
    decidedBy?: ToolCallDecider,
  ): ToolCall {
    const name = plainName(tool) ?? "unknown";
    const target = toolTarget(name, input);
    const known = plainName(toolUseId);
    const print = createHash("sha256").update(JSON.stringify(input) ?? "").digest("hex");
    // "Always allow" answers a gate before there is one, so it lands as approved.
    const gating = state === "waiting" || decidedBy === "always-allow";
    const reported = (c: ToolCall): boolean =>
      gating && c.state === "ungated" && c.tool === name && this.prints.get(c) === print;
    const existing = known
      ? this.calls.find((c) => c.id === known)
      : ([...this.calls].reverse().find(reported) ??
        this.calls.find((c) => this.orphaned.has(c.id) && c.tool === name && c.target === target));
    if (existing) {
      this.orphaned.delete(existing.id);
      this.apply(existing, state, decidedBy);
      return { ...existing };
    }
    const call: ToolCall = {
      id: known ?? randomUUID(),
      tool: name,
      ...(target ? { target } : {}),
      at: Date.now(),
      state,
      ...(decidedBy ? { decidedBy } : {}),
    };
    this.calls.push(call);
    if (state === "ungated") this.prints.set(call, print);
    if (this.calls.length > TOOL_HISTORY_CAP) {
      // A waiting row is one somebody still has to hear the end of, so the
      // oldest settled one goes instead.
      const settled = this.calls.findIndex((c) => c.state !== "waiting");
      this.calls.splice(Math.max(settled, 0), 1);
    }
    return { ...call };
  }

  /** Close a recorded call. Undefined if the cap has already dropped it. */
  settle(id: string, state: ToolCallState, decidedBy?: ToolCallDecider): ToolCall | undefined {
    const call = this.calls.find((c) => c.id === id);
    if (!call) return undefined;
    this.apply(call, state, decidedBy);
    return { ...call };
  }

  private apply(call: ToolCall, state: ToolCallState, decidedBy?: ToolCallDecider): void {
    call.state = state;
    if (decidedBy) call.decidedBy = decidedBy;
    else delete call.decidedBy;
  }
}
