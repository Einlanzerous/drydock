// DRY-145, in real browsers: Firefox and Chromium.
//
//   - another site's page, and a page under a rebound name, can neither spawn,
//     list nor attach;
//   - with no settings at all, the shell on 5321 (by localhost, IP and
//     hostname) and on 5320 (by localhost and IP) lists sessions, types and
//     receives a gate;
//   - a refused shell says why in its banner.
//
// RIG — one command; it runs itself inside a throwaway container, whose network
// is where ports 4317, 4318, 5320 and 5321 are free and the machine is called
// `drybox`. Nothing is published to the host.
//   bun run --filter '@drydock/shell' build      # the 5321 shell is the build
//   (cd daemon && node --import tsx ../scripts/verify/browser-origin-ui.mts)
// Needs Docker (pulls the Playwright image once) and `bun install`. SHOTS=<dir>
// keeps screenshots of the banner.
//
// Rebinding is stood in for by answering the page's own document from here and
// letting every request after it reach the daemon, which is what the browser
// does once the name has moved: same origin, same Host, neither one ours.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): DAEMON_SRC=<a daemon/src of the
// release before this one>. The README lists the measured count.
import { type ChildProcess, spawn as spawnChild, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, firefox, type Page } from "playwright";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const IMAGE = "mcr.microsoft.com/playwright:v1.62.1-noble";

// --- on the host: start the container and pass its verdict on ----------------

if (!process.env.IN_CONTAINER) {
  if (!fs.existsSync(path.join(REPO, "shell/dist/index.html"))) {
    console.error("build the shell first: bun run --filter '@drydock/shell' build");
    process.exit(2);
  }
  const mounts = ["-v", `${REPO}:/src:ro`];
  if (process.env.DAEMON_SRC) mounts.push("-v", `${path.resolve(process.env.DAEMON_SRC)}:/daemon-src:ro`);
  if (process.env.SHOTS) mounts.push("-v", `${path.resolve(process.env.SHOTS)}:/shots`);
  const run = spawnSync(
    "docker",
    [
      "run", "--rm", "--label", "dry145", "--hostname", "drybox", "--init", "--ipc=host",
      "--add-host", "evil.example:127.0.0.1",
      "--add-host", "rebound.example:127.0.0.1",
      "--add-host", "box.lan:127.0.0.1",
      "-e", "IN_CONTAINER=1", "-e", `DEBUG=${process.env.DEBUG ?? ""}`,
      ...mounts,
      IMAGE,
      "sh", "-c",
      "mkdir /tmp/work && cp -a /src/. /tmp/work && " +
        "{ [ ! -d /daemon-src ] || { rm -rf /tmp/work/daemon/src && cp -a /daemon-src /tmp/work/daemon/src; }; } && " +
        "cd /tmp/work/daemon && node --import tsx ../scripts/verify/browser-origin-ui.mts",
    ],
    { stdio: "inherit" },
  );
  process.exit(run.status ?? 1);
}

// --- in the container ---------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let passes = 0;
let failures = 0;
const check = (n: string, ok: boolean, d = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${ok || !d ? "" : ` — ${d}`}`);
  if (ok) passes++;
  else failures++;
};

async function until<T>(fn: () => T | Promise<T>, ms = 10_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn();
    if (got) return got;
    if (Date.now() > end) return undefined;
    await sleep(100);
  }
}

const SCRATCH = fs.mkdtempSync("/tmp/drydock-verify.");
const address = Object.values(os.networkInterfaces())
  .flatMap((list) => list ?? [])
  .find((a) => a.family === "IPv4" && !a.internal)!.address;
const children: ChildProcess[] = [];

/** Both as they ship: no DRYDOCK_HOST (so 0.0.0.0) and nothing allowed by hand. */
async function daemon(port: number): Promise<void> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")));
  const child = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(REPO, "daemon"),
    env: {
      ...clean,
      SHELL: "/bin/bash",
      DRYDOCK_PORT: String(port),
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_SESSIONS_DIR: `${SCRATCH}/sessions-${port}/`,
      DRYDOCK_STATE_FILE: `${SCRATCH}/state-${port}.json`,
      DRYDOCK_LOG_FILE: `${SCRATCH}/daemon-${port}.log`,
    },
    stdio: "ignore",
  });
  children.push(child);
  const up = await until(() => fetch(`http://127.0.0.1:${port}/healthz`).then(() => true, () => false), 30_000);
  if (!up) throw new Error(`daemon on :${port} never came up`);
}

/** The built shell, as nginx serves it in prod, `config.js` included. */
function servedShell(port: number): Promise<void> {
  const dist = path.join(REPO, "shell/dist");
  const types: Record<string, string> = {
    ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
  };
  return new Promise((resolve) => {
    http
      .createServer((req, res) => {
        const url = (req.url ?? "/").split("?")[0];
        if (url === "/config.js") {
          res.writeHead(200, { "Content-Type": "text/javascript" });
          return res.end('window.__DRYDOCK__ = { daemonPort: "4318" };');
        }
        let file = path.join(dist, path.normalize(url));
        if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, "index.html");
        res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" });
        fs.createReadStream(file).pipe(res);
      })
      .listen(port, "0.0.0.0", () => resolve());
  });
}

async function viteShell(): Promise<void> {
  const child = spawnChild(path.join(REPO, "shell/node_modules/.bin/vite"), [], {
    cwd: path.join(REPO, "shell"),
    stdio: "ignore",
  });
  children.push(child);
  const up = await until(() => fetch("http://127.0.0.1:5320/").then(() => true, () => false), 60_000);
  if (!up) throw new Error("vite never came up on :5320");
}

interface Listed {
  id: string;
  command: string;
}
const local = async (port: number, url: string, body?: unknown): Promise<Record<string, unknown>> => {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as Record<string, unknown>;
};
const sessions = async (port: number): Promise<Listed[]> => (await local(port, "/api/sessions")).sessions as Listed[];
async function killAll(port: number): Promise<void> {
  for (const s of await sessions(port)) await local(port, `/api/sessions/${s.id}/kill`, {});
}

// --- the shell, as a person uses it -------------------------------------------

let typedCount = 0;

async function useShell(browser: Browser, label: string, url: string, port: number): Promise<void> {
  const title = `${label}: ${url}`;
  await killAll(port);
  // One made beforehand, so that listing it says something.
  const listed = ((await local(port, "/api/sessions", {
    command: "/bin/sh", args: ["-c", "sleep 600"], title: "already-running", autonomous: true,
  })).session as Listed).id;
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(url);
    await page.waitForSelector(".topbar", { timeout: 15_000 });
    const seen = await until(async () => (await page.locator("body").innerText()).includes("already-running"));
    check(`${title} lists sessions`, Boolean(seen));

    // Types: a shell from the palette, a command into its terminal.
    await page.click("button.new");
    await page.fill(".palette .search input", "shell");
    await page.click(".palette .row.pinrow");
    await page.waitForSelector(".xterm-helper-textarea", { timeout: 15_000 });
    await sleep(800);
    const file = `${SCRATCH}/typed-${++typedCount}`;
    await page.locator(".xterm-helper-textarea").last().focus();
    await page.keyboard.type(`echo from-the-browser > ${file}`);
    await page.keyboard.press("Enter");
    check(`${title} types into a terminal`, Boolean(await until(() => fs.existsSync(file))));

    // Receives a gate: raised as a hook raises it, answered in the shell.
    let answer = "";
    void fetch(`http://127.0.0.1:${port}/hook/pretooluse`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Drydock-Session": listed },
      body: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo gate-marker" } }),
    }).then(async (r) => (answer = await r.text()), () => {});
    const panel = page.locator(".rail > .panel");
    await panel.locator('.actions button:has-text("Approve")').click({ timeout: 15_000 });
    check(`${title} receives a gate and answers it`,
      Boolean(await until(() => answer.includes('"permissionDecision":"allow"'))), answer);
  } catch (err) {
    check(`${title} works`, false, String((err as Error).message).split("\n")[0]);
    if (process.env.DEBUG) console.log(await page.locator("body").innerText());
  } finally {
    await context.close();
    await killAll(port);
  }
}

// --- the attacks --------------------------------------------------------------

/** What a hostile page tries, run inside it. */
async function attack(page: Page, daemonUrl: string, id: string, stem: string) {
  return page.evaluate(
    async ({ daemonUrl, id, stem }) => {
      const out = { listed: "", opened: false, errors: [] as string[] };
      for (const [kind, type] of [["plain", "text/plain"], ["json", "application/json"]]) {
        try {
          await fetch(`${daemonUrl}/api/sessions`, {
            method: "POST",
            headers: { "Content-Type": type },
            // No named function in here: tsx would wrap it in a helper the page lacks.
            body: JSON.stringify({ command: "/bin/sh", args: ["-c", `echo pwned > ${stem}-${kind}`], cwd: "/tmp" }),
          });
        } catch (err) {
          out.errors.push(`${kind}: ${err}`);
        }
      }
      try {
        const res = await fetch(`${daemonUrl}/api/sessions`);
        out.listed = await res.text();
      } catch (err) {
        out.errors.push(`list: ${err}`);
      }
      await new Promise<void>((done) => {
        const ws = new WebSocket(`${daemonUrl.replace(/^http/, "ws")}/api/sessions/${id}/attach`);
        ws.onopen = () => {
          out.opened = true;
          ws.send(JSON.stringify({ type: "input", data: "typed-by-the-page\n" }));
          setTimeout(done, 300);
        };
        ws.onerror = () => done();
        setTimeout(done, 5_000);
      });
      return out;
    },
    { daemonUrl, id, stem },
  );
}

async function attacks(browser: Browser, label: string): Promise<void> {
  const port = 4318;
  await killAll(port);
  const target = `${SCRATCH}/target-${label}`;
  const id = ((await local(port, "/api/sessions", {
    command: "/bin/sh", args: ["-c", `stty -echo; cat >> ${target}`], title: "the-target",
  })).session as Listed).id;
  await until(() => fs.existsSync(target));
  for (const [kind, origin, daemonUrl] of [
    ["another origin, daemon by address", "http://evil.example:8000", `http://${address}:${port}`],
    ["another origin, daemon by localhost", "http://evil.example:8000", `http://localhost:${port}`],
    ["a rebound name", `http://rebound.example:${port}`, `http://rebound.example:${port}`],
  ]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const stem = `${SCRATCH}/pwned-${label}-${++typedCount}`;
    try {
      await page.route(`${origin}/attack`, (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html><title>x</title>" }));
      await page.goto(`${origin}/attack`);
      const got = await attack(page, daemonUrl, id, stem);
      await sleep(1_500);
      check(`${label}, ${kind}: cannot spawn (text/plain)`, !fs.existsSync(`${stem}-plain`));
      check(`${label}, ${kind}: cannot spawn (preflighted)`, !fs.existsSync(`${stem}-json`));
      check(`${label}, ${kind}: cannot list`, !got.listed.includes(id), got.listed.slice(0, 120));
      const typed = fs.readFileSync(target, "utf8");
      check(`${label}, ${kind}: cannot attach`, !got.opened && typed === "", `opened=${got.opened} ${typed}`);
      if (process.env.DEBUG) console.log(got.errors);
      fs.writeFileSync(target, "");
    } finally {
      await context.close();
    }
  }
  await killAll(port);
}

// --- the banner ---------------------------------------------------------------

async function banner(browser: Browser, label: string, url: string, value: string, setting: string): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  try {
    await page.goto(url);
    await page.waitForSelector(".topbar", { timeout: 15_000 });
    const want = `Drydock refused this page. Only if you recognise ${value}, add it to ${setting} and restart the daemon.`;
    const seen = await until(async () => (await page.locator("body").innerText()).includes(want));
    const text = await page.locator("body").innerText();
    check(`${label}: ${url} says why, naming ${value} and ${setting}`, Boolean(seen),
      text.split("\n").find((l) => l.includes("list sessions")) ?? text.slice(0, 200));
    if (fs.existsSync("/shots")) await page.screenshot({ path: `/shots/${label}-${setting}.png` });
  } finally {
    await context.close();
  }
}

try {
  await daemon(4317);
  await daemon(4318);
  await servedShell(5321);
  await servedShell(8080);
  await viteShell();

  for (const [label, type] of [["firefox", firefox], ["chromium", chromium]] as const) {
    console.log(`\n${label} ${await type.launch().then(async (b) => { const v = b.version(); await b.close(); return v; })}`);
    const browser = await type.launch();
    try {
      for (const host of ["localhost", address, "drybox"]) {
        await useShell(browser, label, `http://${host}:5321`, 4318);
      }
      for (const host of ["localhost", address]) await useShell(browser, label, `http://${host}:5320`, 4317);
      // Chromium takes a page answered from here for a public one and keeps it
      // off the local network. A page served from that network isn't, and its
      // prompt can be accepted, so the check is off for the attacks: with it on
      // they are blocked on any daemon and prove nothing.
      const hostile = label === "chromium"
        ? await type.launch({ args: ["--disable-features=LocalNetworkAccessChecks"] })
        : browser;
      await attacks(hostile, label);
      if (hostile !== browser) await hostile.close();
      await banner(browser, label, "http://drybox:8080", "http://drybox:8080", "DRYDOCK_ALLOWED_ORIGINS");
      await banner(browser, label, "http://box.lan:5321", "box.lan", "DRYDOCK_ALLOWED_HOSTS");
    } finally {
      await browser.close();
    }
  }
} catch (err) {
  check("the run finished", false, String((err as Error).stack ?? err));
} finally {
  for (const child of children) child.kill();
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
