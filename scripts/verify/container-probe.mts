// Runs INSIDE the run container for container.mts (DRY-154) and prints what it
// finds as one line of JSON. It reports; the harness judges. Built-ins only.
//
//   node probe.mts facts <host listener ip> <port> <host marker path>
//   node probe.mts eat <MiB>        allocate and touch that much memory
//   node probe.mts fork <count>     start that many processes at once
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";

const [mode, ...rest] = process.argv.slice(2);

const read = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err);
  }
};

const writeError = (file: string): string => {
  try {
    fs.writeFileSync(file, "x");
    return "written";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err);
  }
};

const connect = (host: string, port: number): Promise<string> =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 2000 });
    const done = (result: string): void => {
      socket.destroy();
      resolve(result);
    };
    socket.on("connect", () => done("connected"));
    socket.on("timeout", () => done("timeout"));
    socket.on("error", (err) => done((err as NodeJS.ErrnoException).code ?? "error"));
  });

/** What answers on a loopback port: each stand-in says its own name. */
const whoAnswers = (port: number): Promise<string> =>
  new Promise((resolve) => {
    http
      .get({ host: "127.0.0.1", port, path: "/whoami", timeout: 3000, agent: false }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve(body));
      })
      .on("error", (err) => resolve((err as NodeJS.ErrnoException).code ?? "error"));
  });

if (mode === "eat") {
  const held: Buffer[] = [];
  for (let mib = 0; mib < Number(rest[0]); mib += 16) held.push(Buffer.alloc(16 * 1024 * 1024, 1));
  console.log(`ATE ${held.length * 16}`);
} else if (mode === "fork") {
  let failed = 0;
  const children = Array.from({ length: Number(rest[0]) }, () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    child.on("error", () => failed++);
    return child;
  });
  await new Promise((r) => setTimeout(r, 1000));
  console.log(`FORK_FAILED ${failed}`);
  for (const child of children) child.kill("SIGKILL");
} else {
  const [hostIp, hostPort, marker] = rest;
  const status = read("/proc/self/status");
  const field = (name: string): string => new RegExp(`^${name}:\\s*(.*)$`, "m").exec(status)?.[1] ?? "";
  const facts = {
    uid: process.getuid!(),
    gid: process.getgid!(),
    groups: process.getgroups!(),
    capEff: field("CapEff"),
    capBnd: field("CapBnd"),
    noNewPrivs: field("NoNewPrivs"),
    seccomp: field("Seccomp"),
    // EACCES would only mean "not yours"; EROFS is the read-only root.
    rootWrites: ["/etc/x", "/usr/local/x", "/var/tmp/x", "/x"].map(writeError),
    dockerSockets: ["/var/run/docker.sock", "/run/docker.sock"].filter((f) => fs.existsSync(f)),
    hostMarker: fs.existsSync(marker!),
    // Field 5 of mountinfo is the mount point.
    mounts: read("/proc/self/mountinfo")
      .split("\n")
      .map((line) => line.split(" ")[4]!)
      .filter((at) => !/^\/(proc|sys|dev)(\/|$)/.test(at))
      .sort(),
    interfaces: read("/proc/net/dev")
      .split("\n")
      .slice(2)
      .map((line) => line.split(":")[0]!.trim()),
    routes: read("/proc/net/route").split("\n").slice(1).filter(Boolean).length,
    resolver: read("/etc/resolv.conf").split("\n").filter((l) => /^(nameserver|search|domain)\b/.test(l)),
    hostListener: await connect(hostIp!, Number(hostPort)),
    envKeys: Object.keys(process.env).sort(),
    memoryMax: read("/sys/fs/cgroup/memory.max"),
    swapMax: read("/sys/fs/cgroup/memory.swap.max"),
    pidsMax: read("/sys/fs/cgroup/pids.max"),
    cpuMax: read("/sys/fs/cgroup/cpu.max"),
    relays: {
      hook: await whoAnswers(4461),
      model: await whoAnswers(4462),
      web: await whoAnswers(4463),
    },
    // State 0A is LISTEN. The port is hex.
    listening: ["/proc/net/tcp", "/proc/net/tcp6"]
      .flatMap((f) => read(f).split("\n").slice(1))
      .map((line) => line.trim().split(/\s+/))
      .filter((cols) => cols[3] === "0A")
      .map((cols) => parseInt(cols[1]!.split(":")[1]!, 16))
      .sort(),
    processes: fs
      .readdirSync("/proc")
      .filter((p) => /^\d+$/.test(p))
      .map((p) => read(`/proc/${p}/comm`)),
  };
  console.log(`FACTS ${JSON.stringify(facts)}`);
  // Stays up long enough for the harness to read the host's process list.
  await new Promise((r) => setTimeout(r, 1500));
}
