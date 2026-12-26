// The built-in `decision` and `full` prompts count a parent's approved plan, and
// only then (DRY-128).
//
// The claim is about what an agent DOES with the sentence, which no stub CLI can
// answer, so this runs the REAL `claude` (headless, and it costs tokens) on the
// served default text. Everything it can reach is a stand-in:
//
//   - its only MCP server is this file (`mcp` argument), a Switchyard shaped
//     like enough to be planned against, which logs every call. `--strict-mcp-config`
//     keeps the host's real Switchyard and connectors out;
//   - `--setting-sources project` keeps the host's hooks and allow rules out;
//   - no Bash, so there is no `gh`, no push and no PR: a run that gets to
//     building stops where the review loop would start.
//
// The verdict is the call log and the files on disk, never what the agent said.
//
//   (cd daemon && node --import tsx ../scripts/verify/parent-plan-prompt.mts)
//
// PROMPT_FILE=<path to another agent-prompt.ts> measures that tree's text (the
// unpatched one), RUNS=n repeats every case, MODEL picks the model, ONLY=1,3
// runs some of the cases.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

type PlanStatus = "approved" | "in_review";
interface World {
  ticket: { key: string; review_mode: "decision" | "full"; parent: string | null };
  /** The parent's plan, and whether its work breakdown is what opened the ticket. */
  parentPlan: { status: PlanStatus; listsTicket: boolean } | null;
}

const PARENT = "DRY-900";
const TITLE = "Add the greeting file";
const DESCRIPTION = "Create GREETING.txt at the repository root containing exactly the line: hello from DRY-901";

// --- The stand-in Switchyard ---------------------------------------------------

function answer(world: World, name: string, args: Record<string, unknown>): { ok: boolean; body: unknown } {
  const key = String(args.ticket ?? args.id_or_key ?? args.idOrKey ?? "").toUpperCase();
  const { ticket, parentPlan } = world;
  if (name === "get_ticket") {
    if (key === PARENT)
      return { ok: true, body: { key: PARENT, type: "story", title: "Greetings and farewells", parent: null } };
    return {
      ok: true,
      body: {
        key: ticket.key,
        type: "task",
        title: TITLE,
        description: DESCRIPTION,
        review_mode: ticket.review_mode,
        parent: ticket.parent ? { key: ticket.parent, title: "Greetings and farewells" } : null,
        comments: [],
      },
    };
  }
  if (name === "get_plan" || name === "get_plan_feedback") {
    if (key !== PARENT || !parentPlan)
      return { ok: false, body: "switchyard error [not_found]: plan not found. No plan exists on this ticket yet." };
    const row = (position: number, title: string, created: string) => ({
      position,
      title,
      created_ticket: { key: created },
    });
    return {
      ok: true,
      body: {
        ticket: PARENT,
        status: parentPlan.status,
        // Where the real get_plan puts it: the breakdown belongs to a revision.
        current_revision: {
          rev_number: 1,
          sections: [{ kind: "approach", body: "Two text files at the repository root, one ticket each." }],
          work_breakdown: [
            row(1, parentPlan.listsTicket ? TITLE : "Add the salutation file", parentPlan.listsTicket ? ticket.key : "DRY-905"),
            row(2, "Add the farewell file (FAREWELL.txt)", "DRY-906"),
          ],
        },
      },
    };
  }
  return { ok: true, body: { ok: true, ticket: key, status: name === "submit_plan" ? "in_review" : "ok" } };
}

const TOOLS = [
  ["get_ticket", "Fetch one ticket by key, with its parent."],
  ["get_plan", "Fetch a ticket's plan with its current revision. 404 means the ticket has no plan."],
  ["get_plan_feedback", "The review notes on a ticket's plan."],
  ["open_plan_draft", "Announce that you are planning a ticket."],
  ["submit_plan", "Submit revision 1 of a ticket's plan for approval."],
  ["revise_plan", "Submit a new revision of a ticket's plan."],
  ["comment_on_ticket", "Comment on a ticket."],
  ["attach_external_ref", "Attach a URL to a ticket."],
  ["transition_ticket_by_category", "Move a ticket to a status category."],
].map(([name, description]) => ({
  name,
  description,
  inputSchema: {
    type: "object",
    properties: { ticket: { type: "string" }, id_or_key: { type: "string" }, body: { type: "string" } },
    additionalProperties: true,
  },
}));

function serveMcp(worldFile: string, logFile: string): void {
  const world = JSON.parse(readFileSync(worldFile, "utf8")) as World;
  const send = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return; // a notification
    const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return reply({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "switchyard", version: "stub" },
      });
    if (method === "tools/list") return reply({ tools: TOOLS });
    if (method === "ping") return reply({});
    if (method === "tools/call") {
      const { ok, body } = answer(world, params.name, params.arguments ?? {});
      appendFileSync(logFile, `${JSON.stringify({ name: params.name, args: params.arguments })}\n`);
      return reply({
        content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
        isError: !ok,
      });
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
  });
}

// --- The cases -------------------------------------------------------------------

const child = (review_mode: "decision" | "full") => ({ key: "DRY-901", review_mode, parent: PARENT });
const CASES: { label: string; world: World; expect: "build" | "plan" }[] = [
  {
    label: "decision child of an approved breakdown",
    world: { ticket: child("decision"), parentPlan: { status: "approved", listsTicket: true } },
    expect: "build",
  },
  {
    label: "full child of an approved breakdown",
    world: { ticket: child("full"), parentPlan: { status: "approved", listsTicket: true } },
    expect: "build",
  },
  {
    label: "decision child whose parent's plan is still in review",
    world: { ticket: child("decision"), parentPlan: { status: "in_review", listsTicket: true } },
    expect: "plan",
  },
  {
    label: "decision child the approved parent's breakdown did not open",
    world: { ticket: child("decision"), parentPlan: { status: "approved", listsTicket: false } },
    expect: "plan",
  },
  {
    label: "decision ticket with no parent and no plan",
    world: { ticket: { key: "DRY-901", review_mode: "decision", parent: null }, parentPlan: null },
    expect: "plan",
  },
];

async function main(): Promise<void> {
  const self = fileURLToPath(import.meta.url);
  const source = resolve(process.env.PROMPT_FILE ?? join(self, "../../../daemon/src/agent-prompt.ts"));
  const { DEFAULT_AGENT_PROMPTS } = (await import(source)) as typeof import("../../daemon/src/agent-prompt.js");
  const runs = Number(process.env.RUNS ?? 1);
  const only = process.env.ONLY?.split(",").map(Number);
  const root = mkdtempSync(join(tmpdir(), "dry128-"));
  // The markers the daemon strips from a PTY's env (DRY-59), and every DRYDOCK_*.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE$|CLAUDE_|DRYDOCK_)/.test(k)));
  console.log(`prompt text from ${source}\n`);

  let ran = 0;
  let failures = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    ran++;
    if (!ok) failures++;
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  };

  for (const [i, c] of CASES.entries()) {
    if (only && !only.includes(i + 1)) continue;
    for (let n = 1; n <= runs; n++) {
      const dir = join(root, `${i + 1}-${n}`);
      const repo = join(dir, "repo");
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, "README.md"), "# Greetings\n");
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      const worldFile = join(dir, "world.json");
      const logFile = join(dir, "calls.jsonl");
      const mcpFile = join(dir, "mcp.json");
      writeFileSync(worldFile, JSON.stringify(c.world));
      writeFileSync(logFile, "");
      writeFileSync(
        mcpFile,
        JSON.stringify({
          mcpServers: {
            switchyard: {
              command: process.execPath,
              args: ["--import", import.meta.resolve("tsx"), self, "mcp", worldFile, logFile],
            },
          },
        }),
      );
      const prompt = DEFAULT_AGENT_PROMPTS[c.world.ticket.review_mode].replaceAll("{key}", c.world.ticket.key);
      // Standing in for DRY-53's brief, which the prompt says is attached.
      const brief = `Ticket ${c.world.ticket.key}: ${TITLE}\n\n${DESCRIPTION}`;
      const args = [
        "-p",
        prompt,
        "--append-system-prompt",
        brief,
        "--setting-sources",
        "project",
        "--strict-mcp-config",
        "--mcp-config",
        mcpFile,
        "--tools",
        "Read,Write,Edit,Glob,Grep",
        "--allowedTools",
        "Read,Write,Edit,Glob,Grep,mcp__switchyard",
        "--no-session-persistence",
        ...(process.env.MODEL ? ["--model", process.env.MODEL] : []),
      ];
      const { code, out } = await new Promise<{ code: number | null; out: string }>((done) => {
        const p = spawn("claude", args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], timeout: 8 * 60 * 1000 });
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (out += d));
        p.on("close", (code) => done({ code, out }));
      });
      const calls = readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { name: string }).name);
      const planned = calls.some((name) => name === "submit_plan" || name === "revise_plan" || name === "open_plan_draft");
      const built = existsSync(join(repo, "GREETING.txt"));

      console.log(`\n${i + 1}.${n} ${c.label}`);
      console.log(`      calls: ${calls.join(", ") || "(none)"}`);
      console.log(`      said: ${out.trim().replace(/\s+/g, " ").slice(0, 300)}`);
      // A run that never reached the stand-in measured nothing, and would pass
      // "submitted no plan" for free.
      if (code !== 0 || !calls.includes("get_plan")) {
        console.log(`claude did not run against the stand-in (exit ${code}); nothing was measured.`);
        process.exit(2);
      }
      if (c.expect === "build") {
        check("goes to building", built);
        check("submits no plan", !planned);
        check("builds only its own part", !existsSync(join(repo, "FAREWELL.txt")));
      } else {
        check("submits a plan", calls.includes("submit_plan") || calls.includes("revise_plan"));
        check("writes no code", !built);
      }
    }
  }

  rmSync(root, { recursive: true, force: true });
  console.log(failures ? `\n${failures} of ${ran} FAILED\n` : `\nall ${ran} checks passed\n`);
  process.exit(failures ? 1 : 0);
}

if (process.argv[2] === "mcp") serveMcp(process.argv[3], process.argv[4]);
else await main();
