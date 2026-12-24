// What `PreToolUse` answered for a call, kept for the prompt the CLI may still
// raise about it (DRY-123).
//
// The CLI applies the user's `ask` rules whatever that hook returns, and asks
// again through `PermissionRequest`, which carries no `tool_use_id`. So a call
// is known by its tool, its exact input, and the subagent making it.
//
// Every doubt is settled by forgetting: a missing entry costs one more gate,
// while a stale "approved" runs something nobody was asked about. In memory only,
// so a restarted daemon asks again.
import { createHash } from "node:crypto";

/**
 * `approved`: a person said allow, or chose always-allow. `mode`: allowed by
 * the permission mode, so nobody was asked. `handed-back`: a supervised gate
 * went unanswered and the CLI's own prompt has the question.
 */
export type PreAnswer = "approved" | "mode" | "handed-back";

export interface HookCall {
  tool: string;
  input: unknown;
  /** `agent_id` on a subagent's hooks, absent on the main agent's. */
  agent: unknown;
}

const keyOf = ({ tool, input, agent }: HookCall): string =>
  createHash("sha256")
    .update(JSON.stringify([tool, typeof agent === "string" ? agent : null, input]))
    .digest("hex");

export class PreAnswers {
  private readonly held = new Map<string, { answer: PreAnswer; callId?: string }>();

  /** One per call: of two identical calls, the later answer is the one kept. */
  set(call: HookCall, answer: PreAnswer, callId?: string): void {
    this.held.set(keyOf(call), { answer, callId });
  }

  /** Read once. */
  take(call: HookCall): { answer: PreAnswer; callId?: string } | undefined {
    const key = keyOf(call);
    const entry = this.held.get(key);
    this.held.delete(key);
    return entry;
  }

  /** `finishedId` keeps one of two identical calls from dropping the other's. */
  forget(call: HookCall, finishedId?: unknown): void {
    const key = keyOf(call);
    const callId = this.held.get(key)?.callId;
    if (typeof finishedId === "string" && callId && callId !== finishedId) return;
    this.held.delete(key);
  }

  clear(): void {
    this.held.clear();
  }
}
