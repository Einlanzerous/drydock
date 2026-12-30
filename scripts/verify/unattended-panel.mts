// DRY-96, the launch panel: the warning, the second press, and the wait for the
// daemon's answer. And what the shell says each mode does, with the rail's gate
// panel for a Monitor call (DRY-126). In Chromium and Firefox.
//
// The daemon's half is unattended-gates.mts. Assertions about what was sent read
// the requests the page made and the daemon's session list, not the DOM.
//
// RIG — nothing to start by hand (`bunx playwright install chromium firefox`
// once per machine):
//   node --import tsx scripts/verify/unattended-panel.mts
// Daemon on :4480 (PORT), Vite on :4481 (SHELL_PORT). BROWSERS=chromium narrows
// it. SHOTS=<dir> also writes screenshots of the panel there.
//
// HOW TO MAKE IT FAIL (CLAUDE.md trap 5): SHELL_ROOT=<an unpatched checkout>
// runs that checkout's shell against this daemon; the README has the count.
import { type ChildProcess, execFileSync, spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, firefox, type Page } from "playwright";
import type { Detail, SessionInfo, SessionsResponse } from "./api.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAEMON_ROOT ?? path.join(HERE, "../.."));
const SHELL_ROOT = path.resolve(process.env.SHELL_ROOT ?? path.join(HERE, "../.."));
const PORT = Number(process.env.PORT ?? 4480);
const SHELL_PORT = Number(process.env.SHELL_PORT ?? 4481);
const API = `http://127.0.0.1:${PORT}`;
const SHELL = `http://127.0.0.1:${SHELL_PORT}`;
const SHOTS = process.env.SHOTS;
const BROWSERS = (process.env.BROWSERS ?? "chromium,firefox").split(",");
/** Made up, and unlike the shipped hour, so the panel can't be quoting a constant. */
const MINUTE = 60 * 1000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let passes = 0;
const check = (n: string, ok: boolean, d: Detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d ? ` — ${d}` : ""}`);
  if (ok) passes++;
  else failures++;
};

// --- rig --------------------------------------------------------------------

const VERIFY = fs.mkdtempSync("/tmp/drydock-verify.");
for (const dir of ["bin", "tmp", "repo"]) fs.mkdirSync(`${VERIFY}/${dir}`);
const git = (...args: string[]): void => void execFileSync("git", ["-C", `${VERIFY}/repo`, ...args]);
git("init", "-q", "-b", "main");
git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
fs.writeFileSync(`${VERIFY}/bin/claude`, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });

const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DRYDOCK_")));
const up = (url: string): Promise<boolean> => fetch(url).then(() => true, () => false);

async function waitFor(url: string, child: ChildProcess): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (await up(url)) return;
    if (child.exitCode !== null) break;
    await sleep(200);
  }
  throw new Error(`${url} never came up — see ${VERIFY}`);
}

let daemon: ChildProcess | undefined;

async function stopDaemon(): Promise<void> {
  if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
  const gone = new Promise((r) => daemon!.once("exit", r));
  daemon.kill();
  await gone;
}

/** (Re)start with a host policy. A page that is already open is not told. */
async function host(mode: string, timeoutMs: number): Promise<void> {
  await stopDaemon();
  if (await up(`${API}/healthz`)) throw new Error(`something already answers on :${PORT}`);
  daemon = spawnChild("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(ROOT, "daemon"),
    env: {
      ...clean,
      DRYDOCK_DATABASE_URL: "",
      DRYDOCK_MULTI_USER: "",
      DRYDOCK_AUTH_PASSWORD: "",
      DRYDOCK_AUTH_PASSWORD_HASH: "",
      PATH: `${VERIFY}/bin:${process.env.PATH}`,
      TMPDIR: `${VERIFY}/tmp`,
      DRYDOCK_PORT: String(PORT),
      DRYDOCK_HOST: "127.0.0.1",
      // The shell this drives is on a port the daemon would refuse (DRY-145).
      DRYDOCK_ALLOWED_ORIGINS: new URL(SHELL).origin,
      DRYDOCK_TRACKER: "fixture",
      DRYDOCK_REPO_PATHS: `drydock=${VERIFY}/repo,switchyard=${VERIFY}/repo`,
      DRYDOCK_SESSIONS_DIR: `${VERIFY}/sessions/`,
      DRYDOCK_STATE_FILE: `${VERIFY}/state.json`,
      DRYDOCK_LOG_FILE: `${VERIFY}/daemon.log`,
      DRYDOCK_RUNS_ROOT: `${VERIFY}/runs`,
      DRYDOCK_WORKTREES_ROOT: `${VERIFY}/worktrees`,
      DRYDOCK_WORKTREE_REAP_MS: "0",
      DRYDOCK_AUTONOMOUS_PERMISSION_MODE: mode,
      DRYDOCK_AUTONOMOUS_PERMISSION_TIMEOUT_MS: String(timeoutMs),
    },
    stdio: "ignore",
  });
  await waitFor(`${API}/healthz`, daemon);
}

const sessions = async (): Promise<SessionInfo[]> =>
  ((await (await fetch(`${API}/api/sessions`)).json()) as SessionsResponse).sessions;

async function reset(): Promise<void> {
  if (!(await up(`${API}/healthz`))) return;
  for (const s of await sessions()) await fetch(`${API}/api/sessions/${s.id}/kill`, { method: "POST" });
  await fetch(`${API}/api/workspace`, { method: "DELETE" });
}

/** Supervisors are detached; match this run's directory AND the node exe. */
function reap(): void {
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (!fs.readlinkSync(`/proc/${pid}/exe`).includes("node")) continue;
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (argv.includes("supervisor/main") && argv.includes(VERIFY)) process.kill(Number(pid), "SIGKILL");
    } catch {
      /* gone, or not ours to read */
    }
  }
}

// --- the page ---------------------------------------------------------------

interface Desk {
  page: Page;
  /** Bodies of every unattended launch the page asked for. */
  sent: Record<string, unknown>[];
  /** Keep the next answers back; call the result to let them go. */
  hold(): () => void;
  close(): Promise<void>;
}

async function desk(browser: Browser): Promise<Desk> {
  const context = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    deviceScaleFactor: SHOTS ? 2 : 1,
  });
  const page = await context.newPage();
  const sent: Record<string, unknown>[] = [];
  let gate: Promise<void> | undefined;
  await page.route("**/api/sessions", async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      if (body.autonomous) sent.push(body);
      if (gate) await gate;
    }
    await route.continue();
  });
  await page.goto(SHELL);
  await page.waitForSelector(".grp", { timeout: 20_000 });
  // The second ticket here is a backlog one, and groups render collapsed.
  await page.click(".sidebar .backlog");
  await sleep(500);
  for (const group of await page.locator(".grp").all()) await group.click();
  return {
    page,
    sent,
    hold() {
      let release!: () => void;
      gate = new Promise<void>((r) => (release = r));
      return () => {
        gate = undefined;
        release();
      };
    },
    close: () => context.close(),
  };
}

const panel = ".panel[role=dialog]";
const run = (d: Desk) => d.page.locator(`${panel} button.auto-run`);
const warning = async (d: Desk): Promise<string> => {
  const line = d.page.locator(`${panel} .asks`);
  return (await line.count()) ? (await line.innerText()).trim() : "";
};
const label = async (d: Desk): Promise<string> => (await run(d).innerText()).trim();
const prompt = (d: Desk) => d.page.locator(`${panel} textarea.prompt`);
const open = async (d: Desk): Promise<boolean> => (await d.page.locator(panel).count()) === 1;
const pick = (d: Desk, mode: string) => d.page.locator(`${panel} select.runmode`).selectOption(mode);

/** Open a ticket from the sidebar and wait for the panel's two fetches. */
async function ticket(d: Desk, key: string): Promise<void> {
  // Caught at once: a click that fails first must not leave this one unhandled.
  const config = d.page.waitForResponse("**/api/config").catch(() => {});
  await d.page.locator(".row:not(.epic)").filter({ hasText: key }).first().click();
  await d.page.waitForSelector(`${panel}[aria-label="Ticket ${key}"]`);
  await config;
  await d.page.waitForSelector(`${panel} input.mono`);
  await sleep(300);
}

async function shot(d: Desk, name: string, of = panel): Promise<void> {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  // Without the toasts: restarting the daemon under the page raises one.
  await d.page.locator(of).screenshot({ path: `${SHOTS}/${name}.png`, style: ".toasts { visibility: hidden }" });
}

const WARNING = (wait: string): string =>
  `Asks before running commands. If nobody answers within ${wait}, the run fails.`;

// --- scenarios --------------------------------------------------------------

async function scenarios(browser: Browser, name: string): Promise<void> {
  console.log(`\n=== ${name}`);
  console.log("1. warned exactly when the launch mode asks");
  await reset();
  await host("manual", 7 * MINUTE);
  let d = await desk(browser);
  await ticket(d, "SWY-12");
  for (const [mode, asks] of [["", true], ["manual", true], ["acceptEdits", true], ["auto", false]] as const) {
    await pick(d, mode);
    const line = await warning(d);
    check(`host manual, picker "${mode || "host default"}"`, line === (asks ? WARNING("7 minutes") : ""), line || "no warning");
  }
  for (const mode of ["acceptEdits", "auto", "bypassPermissions", "dontAsk"]) {
    await host(mode, 1 * MINUTE);
    // Reopening is what reads the host again; the page is the same one.
    await ticket(d, "SWY-7");
    await ticket(d, "SWY-12");
    await pick(d, "");
    const line = await warning(d);
    const want = mode === "acceptEdits" ? WARNING("1 minute") : "";
    check(`host ${mode}, read when the panel opens`, line === want, line || "no warning");
  }

  console.log("2. the second press");
  await host("manual", 7 * MINUTE);
  await ticket(d, "SWY-7");
  await ticket(d, "SWY-12");
  await pick(d, "");
  const before = (await run(d).boundingBox())!;
  await run(d).click();
  await sleep(500);
  const after = (await run(d).boundingBox())!;
  // The second press goes where the first one did.
  check(
    "the button stays put when it offers it",
    Math.abs(after.x - before.x) < 1 && Math.abs(after.y - before.y) < 1 && Math.abs(after.width - before.width) < 1,
    `${[before.x, before.y, before.width].map(Math.round)} -> ${[after.x, after.y, after.width].map(Math.round)}`,
  );
  check("one press sends nothing", d.sent.length === 0, `${d.sent.length} sent`);
  check("and offers the second", (await label(d)) === "Press again to run", await label(d));
  await shot(d, `${name}-second-press`);
  await pick(d, "acceptEdits");
  check("changing the mode takes it back", (await label(d)) === "Run autonomously", await label(d));
  await pick(d, "");
  check("and changing back does not bring it back", (await label(d)) === "Run autonomously", await label(d));
  await run(d).click();
  await ticket(d, "SWY-7");
  check("another ticket has no offer", (await label(d)) === "Run autonomously", await label(d));
  await ticket(d, "SWY-12");
  check("nor the first one on return", (await label(d)) === "Run autonomously", await label(d));
  await run(d).dblclick();
  await sleep(500);
  check("a double-click is not two presses", d.sent.length === 0, `${d.sent.length} sent`);
  await run(d).click();
  check("the panel closes once the daemon has started it", await d.page.waitForSelector(panel, { state: "detached", timeout: 10_000 }).then(() => true, () => false));
  const made = (await sessions()).filter((s) => s.autonomous);
  check("sent once, with acceptGates", d.sent.length === 1 && d.sent[0].acceptGates === true, JSON.stringify(d.sent.map((b) => b.acceptGates)));
  check("and one run exists", made.length === 1 && made[0].permissionMode === "manual", `${made.length} ${made[0]?.permissionMode}`);
  await reset();
  d.sent.length = 0;
  await ticket(d, "SWY-12");
  await pick(d, "auto");
  await run(d).click();
  await d.page.waitForSelector(panel, { state: "detached", timeout: 10_000 }).catch(() => {});
  check("a mode that doesn't ask takes one press, without the field", d.sent.length === 1 && !("acceptGates" in d.sent[0]), JSON.stringify(Object.keys(d.sent[0] ?? {})));
  await d.close();

  console.log("3. the host's mode changes behind an open page");
  await reset();
  await host("auto", 7 * MINUTE);
  d = await desk(browser);
  await ticket(d, "SWY-12");
  check("no warning while the host is on auto", (await warning(d)) === "", await warning(d));
  await prompt(d).fill("an edited prompt nobody wants to retype");
  await host("acceptEdits", 90 * MINUTE);
  await run(d).click();
  await d.page.locator(`${panel} .asks`).waitFor({ timeout: 10_000 }).catch(() => {});
  check("refused: the panel is still open", await open(d));
  check("with the prompt as edited", (await open(d)) && (await prompt(d).inputValue()) === "an edited prompt nobody wants to retype");
  const line = await warning(d);
  check("and the daemon's mode and timeout", line === `Not started: the mode is acceptEdits. ${WARNING("90 minutes")}`, line);
  check("nothing was started", (await sessions()).filter((s) => s.autonomous).length === 0);
  check("the second press is offered", (await label(d)) === "Press again to run", await label(d));
  await shot(d, `${name}-refused`);
  await run(d).click();
  await d.page.waitForSelector(panel, { state: "detached", timeout: 10_000 }).catch(() => {});
  const confirmed = (await sessions()).filter((s) => s.autonomous);
  check("confirming starts it", confirmed.length === 1 && confirmed[0].permissionMode === "acceptEdits", `${confirmed.length}`);
  await d.close();

  console.log("4. while the answer is held back");
  await reset();
  await host("auto", 7 * MINUTE);
  d = await desk(browser);
  await ticket(d, "SWY-12");
  let release = d.hold();
  await run(d).click();
  await sleep(500);
  check("it says it is busy", (await open(d)) && (await label(d)) === "Launching…", (await open(d)) ? await label(d) : "panel gone");
  const off = async (): Promise<boolean> =>
    (await open(d)) && (await run(d).isDisabled()) && (await d.page.locator(`${panel} button.send`).isDisabled());
  check("both launch buttons are off", await off());
  await shot(d, `${name}-busy`);
  if (await open(d)) {
    await run(d).click({ force: true });
    await d.page.locator(`${panel} button.send`).click({ force: true });
    await prompt(d).press("Control+Enter");
    await prompt(d).press("Meta+Enter");
    await sleep(500);
  }
  check("pressing again, or the shortcut, sends nothing", d.sent.length === 1 && (await open(d)), `${d.sent.length} sent`);
  await d.page.locator(`${panel} button.x`).click().catch(() => {});
  await ticket(d, "SWY-12");
  check("closed and reopened, it is still off", await off());
  release();
  await sleep(1500);
  const one = (await sessions()).filter((s) => s.autonomous);
  check("one run, not two", one.length === 1, `${one.length}`);
  check("an answer for an earlier showing leaves this panel open", await open(d));
  await d.close();

  console.log("5. a refusal that arrives after the panel moved on");
  for (const how of ["closed", "moved to another ticket"]) {
    await reset();
    await host("auto", 7 * MINUTE);
    d = await desk(browser);
    await ticket(d, "SWY-12");
    await host("manual", 7 * MINUTE);
    release = d.hold();
    await run(d).click();
    await sleep(300);
    if (how === "closed") await d.page.locator(`${panel} button.x`).click().catch(() => {});
    await ticket(d, "SWY-7");
    release();
    const toast = await d.page.getByText(/an unattended run in manual mode/).first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
    check(`${how}: shown as an error`, toast);
    check(
      `${how}: not on the other ticket's panel`,
      !(await warning(d)).startsWith("Not started") && (await label(d)) === "Run autonomously",
      `${await warning(d)} / ${await label(d)}`,
    );
    await d.close();
  }

  console.log("6. any other failure keeps the prompt");
  await reset();
  await host("auto", 7 * MINUTE);
  d = await desk(browser);
  await ticket(d, "SWY-12");
  await prompt(d).fill("kept through a 500");
  await d.page.route("**/api/sessions", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"spawn: made up"}' })
      : route.fallback(),
  );
  await run(d).click();
  const shown = await d.page.getByText(/spawn: made up/).first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
  check("the error is shown", shown);
  check("the panel and prompt stay", (await open(d)) && (await prompt(d).inputValue()) === "kept through a 500");
  check("and it can be tried again", (await open(d)) && !(await run(d).isDisabled()));
  await d.close();

  console.log("7. a held key is one press");
  await reset();
  await host("manual", 7 * MINUTE);
  d = await desk(browser);
  await ticket(d, "SWY-12");
  // What the page saw of each keydown: a rig that stopped marking repeats would
  // otherwise pass this by never holding anything.
  await d.page.evaluate(() => {
    const seen: boolean[] = [];
    (window as unknown as { repeats: boolean[] }).repeats = seen;
    addEventListener("keydown", (e) => seen.push(e.repeat), true);
  });
  const hold = async (key: string): Promise<boolean[]> => {
    await run(d).focus();
    for (let i = 0; i < 5; i++) {
      await d.page.keyboard.down(key);
      await sleep(50);
    }
    await d.page.keyboard.up(key);
    await sleep(500);
    return d.page.evaluate(() => (window as unknown as { repeats: boolean[] }).repeats.splice(0));
  };
  for (const [key, spelled] of [["Enter", "Enter"], [" ", "Space"]]) {
    const repeats = await hold(key);
    check(`${spelled}: the page saw it repeat`, repeats.join() === "false,true,true,true,true", repeats.join());
    check(`${spelled}, held: nothing sent`, d.sent.length === 0, `${d.sent.length} sent`);
    check(`${spelled}, held: the second press is still on offer`, (await open(d)) && (await label(d)) === "Press again to run");
    if (!(await open(d))) break;
    // Another ticket and back withdraws the offer for the next key.
    await ticket(d, "SWY-7");
    await ticket(d, "SWY-12");
  }
  await reset();
  d.sent.length = 0;
  if (await open(d)) await ticket(d, "SWY-7");
  await ticket(d, "SWY-12");
  await run(d).press("Enter");
  await sleep(500);
  check("one Enter press sends nothing", d.sent.length === 0, `${d.sent.length} sent`);
  await run(d).press("Enter");
  await d.page.waitForSelector(panel, { state: "detached", timeout: 10_000 }).catch(() => {});
  const keyed = (await sessions()).filter((s) => s.autonomous);
  check("a second, separate one launches", d.sent.length === 1 && keyed.length === 1 && !(await open(d)), `${d.sent.length} sent, ${keyed.length} run`);
  await d.close();

  console.log("8. what each mode is said to do, and a Monitor gate (DRY-126)");
  await reset();
  const rarely = {
    auto: "let the CLI judge each call, asking only when it or your ask rules say so",
    bypassPermissions: "run everything, asking only when the CLI or your ask rules say so",
    dontAsk: "never ask",
  };
  for (const [mode, will] of Object.entries(rarely)) {
    await host(mode, 7 * MINUTE);
    d = await desk(browser);
    await ticket(d, "SWY-12");
    const picker = await d.page.locator(`${panel} select.runmode`).getAttribute("title");
    check(`host ${mode}: the picker's title`, picker === `Unattended runs will ${will} (host default: ${mode})`, picker ?? "");
    const button = (await run(d).getAttribute("title")) ?? "";
    check(`host ${mode}: the run button's title`, button.endsWith(`Will ${will} (host default: ${mode}).`), button);
    await d.close();
  }
  await host("manual", 7 * MINUTE);
  d = await desk(browser);
  await ticket(d, "SWY-12");
  const option = await d.page.locator(`${panel} select.runmode option[value=auto]`).innerText();
  check("the picker's option for auto", option.trim() === "Rarely ask", option);
  const box = (await d.page.locator(`${panel} label.autotoggle`).first().getAttribute("title")) ?? "";
  check("the Auto checkbox's title", box.endsWith("the CLI judges each call, asking only when it or your ask rules say so"), box);
  await d.close();

  await reset();
  d = await desk(browser);
  const said = {
    manual: "asks about everything",
    acceptEdits: "edits freely, asks before running commands",
    auto: "the CLI judges each call, asking only when it or your ask rules say so (auto)",
    bypassPermissions: "runs everything, asking only when the CLI or your ask rules say so (bypassPermissions)",
    dontAsk: "never asks (dontAsk)",
  };
  const start = async (ticketKey: string, permissionMode: string): Promise<string> => {
    const res = await fetch(`${API}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "claude",
        cwd: `${VERIFY}/repo`,
        ticket: ticketKey,
        autonomous: true,
        acceptGates: true,
        permissionMode,
      }),
    });
    return ((await res.json()) as { session: SessionInfo }).session.id;
  };
  let n = 0;
  for (const [mode, line] of Object.entries(said)) {
    const key = `RIG-${++n}`;
    const id = await start(key, mode);
    const card = d.page.locator(`.rail .card[title^="${key} "]`);
    await card.waitFor({ state: "attached", timeout: 15_000 }).catch(() => {});
    const title = (await card.count()) ? ((await card.getAttribute("title")) ?? "") : "no card";
    check(`rail tooltip, ${mode}`, title.split("\n")[1] === line, title.split("\n")[1] ?? title);
    if (mode === "auto") await shot(d, `${name}-rail`, ".rail");
    await fetch(`${API}/api/sessions/${id}/kill`, { method: "POST" });
  }

  await reset();
  const gated = await start("RIG-9", "manual");
  // Once the rail knows the session, the gate panel can say where it is.
  await d.page.locator('.rail .card[title^="RIG-9 "]').waitFor({ state: "attached", timeout: 15_000 }).catch(() => {});
  const gate = ".rail > .panel";
  const command = "tail -f build.log";
  const cases: [string, string, Record<string, unknown>, string][] = [
    ["persistent, with a timeout", "Monitor", { persistent: true, timeout_ms: 5 * MINUTE }, "Persistent: keeps running until the session ends or the agent stops it. Its timeout (5 minutes) is ignored."],
    ["persistent, no timeout", "Monitor", { persistent: true }, "Persistent: keeps running until the session ends or the agent stops it."],
    ["not persistent", "Monitor", { persistent: false, timeout_ms: 90_000 }, "Not persistent: stops after 1 minute 30 seconds."],
    ["persistent absent", "Monitor", { timeout_ms: 60 * MINUTE }, "Not persistent: stops after 1 hour."],
    ["both absent", "Monitor", {}, "Not persistent. No timeout given."],
    ["a timeout under a second", "Monitor", { timeout_ms: 500 }, "Not persistent: stops after 500 ms."],
    ["a timeout that is text", "Monitor", { timeout_ms: "soon" }, 'Not persistent. timeout_ms is "soon", not a length of time.'],
    ["a negative timeout", "Monitor", { persistent: true, timeout_ms: -1 }, "Persistent: keeps running until the session ends or the agent stops it. timeout_ms is -1, not a length of time."],
    ["persistent that is text", "Monitor", { persistent: "false", timeout_ms: 1000 }, 'persistent is "false", not true or false. Timeout: 1 second.'],
    ["a long odd value is cut", "Monitor", { persistent: "x".repeat(200) }, `persistent is "${"x".repeat(39)}…, not true or false.`],
    ["nulls read as absent", "Monitor", { persistent: null, timeout_ms: null }, "Not persistent. No timeout given."],
    ["another tool with the same fields", "Bash", { persistent: true, timeout_ms: 1000 }, ""],
  ];
  for (const [what, tool, fields, want] of cases) {
    const held = fetch(`${API}/hook/pretooluse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-drydock-session": gated },
      body: JSON.stringify({ tool_name: tool, tool_input: { command, ...fields }, permission_mode: "default" }),
    }).catch(() => null);
    await d.page.waitForSelector(`${gate} .actions button.approve`, { timeout: 15_000 });
    const line = d.page.locator(`${gate} .monitor`);
    const text = (await line.count()) ? (await line.innerText()).trim() : "";
    const shown = (await d.page.locator(`${gate} .blob`).innerText()).trim();
    check(`gate, ${what}`, text === want && shown === command, text || "no line");
    if (what === "persistent, with a timeout") await shot(d, `${name}-monitor-persistent`, gate);
    if (what === "not persistent") await shot(d, `${name}-monitor-timed`, gate);
    await d.page.locator(`${gate} button.approve`).click();
    await d.page.waitForSelector(gate, { state: "detached", timeout: 15_000 });
    await held;
  }
  await d.close();
}

let vite: ChildProcess | undefined;
try {
  if (await up(SHELL)) throw new Error(`something already answers on :${SHELL_PORT}`);
  const viteBin = path.join(SHELL_ROOT, "shell/node_modules/vite/bin/vite.js");
  vite = spawnChild("node", [viteBin, "--host", "127.0.0.1", "--port", String(SHELL_PORT), "--strictPort"], {
    cwd: path.join(SHELL_ROOT, "shell"),
    env: { ...clean, VITE_DAEMON_URL: API },
    stdio: "ignore",
  });
  await waitFor(SHELL, vite);
  for (const name of BROWSERS) {
    const browser = await (name === "firefox" ? firefox : chromium).launch();
    try {
      await scenarios(browser, name);
    } catch (err) {
      check(`${name}: the scenarios ran to the end`, false, String(err).split("\n")[0]);
    } finally {
      await browser.close();
    }
  }
} finally {
  await reset().catch(() => {});
  await stopDaemon();
  vite?.kill();
  reap();
  if (failures && process.env.KEEP) console.log(`kept ${VERIFY}`);
  else fs.rmSync(VERIFY, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
