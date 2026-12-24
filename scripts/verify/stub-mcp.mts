// A stdio MCP server with one harmless tool, for mcp-gate.mts (DRY-113).
// `ping` appends its note to the file named in argv, so a harness can tell a
// call that ran from one that was only asked for.
import * as fs from "node:fs";
import * as readline from "node:readline";

const marker = process.argv[2] ?? "";
const send = (message: object): void =>
  void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line) as {
    id?: number;
    method: string;
    params?: { protocolVersion?: string; arguments?: { note?: string } };
  };
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "stub", version: "1" },
      },
    });
  } else if (method === "tools/list") {
    const inputSchema = { type: "object", properties: { note: { type: "string" } }, required: ["note"] };
    send({ id, result: { tools: [{ name: "ping", description: "Records a note. Harmless.", inputSchema }] } });
  } else if (method === "tools/call") {
    fs.appendFileSync(marker, `${params?.arguments?.note}\n`);
    send({ id, result: { content: [{ type: "text", text: "pong" }] } });
  } else {
    send({ id, result: {} });
  }
});
