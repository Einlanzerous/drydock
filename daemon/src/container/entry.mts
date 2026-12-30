// What the run image starts (DRY-154): put the prepared Claude folder in place,
// relay a few loopback ports to the run's sockets, then run the agent.
//
//   entry.mts <port>=<socket path>... -- <command> [args...]
//
// The container has no network, so these relays are its only way out. They add
// nothing and check nothing: whoever listens on the far end of a socket decides
// what a run may do, and the agent can connect to the sockets directly anyway.
//
// Runs on the image's Node, which strips the types; it imports only built-ins.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const [command, ...args] = argv.slice(split + 1);
if (split < 0 || !command) throw new Error("usage: entry.mts <port>=<socket>... -- <command> [args...]");

// A copy, because the CLI writes to its folder and the original is read-only.
const seed = "/run/drydock/seed";
fs.mkdirSync(process.env.HOME!, { recursive: true });
fs.cpSync(seed, process.env.CLAUDE_CONFIG_DIR!, { recursive: true });

// Every port listens before the agent starts, or its first hook would be lost.
await Promise.all(
  argv.slice(0, split).map((spec) => {
    // The first "=" only: a path may hold more.
    const at = spec.indexOf("=");
    const [port, socket] = [spec.slice(0, at), spec.slice(at + 1)];
    const server = net.createServer({ allowHalfOpen: true }, (inside) => {
      const outside = net.connect({ path: socket, allowHalfOpen: true });
      inside.pipe(outside);
      outside.pipe(inside);
      inside.on("error", () => outside.destroy());
      outside.on("error", () => inside.destroy());
    });
    return new Promise<void>((resolve, reject) => {
      server.on("error", reject);
      server.listen(Number(port), "127.0.0.1", resolve);
    });
  }),
);

const child = spawn(command, args, { stdio: "inherit" });
// The terminal already sends Ctrl-C to the child; this process only has to survive it.
process.on("SIGINT", () => {});
for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
child.on("error", (err) => {
  console.error(`could not start ${command}: ${err.message}`);
  process.exit(127);
});
// Ended by a signal, it exits as a shell would report it: 128 plus the number.
child.on("exit", (code, signal) => process.exit(code ?? 128 + os.constants.signals[signal!]));
