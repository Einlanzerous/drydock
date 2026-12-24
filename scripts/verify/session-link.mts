// DRY-108: `<shell>#session=<id>` opens the shell on that session, and leaves
// the saved desk exactly as it was.
//
// The second half is the one that needs a harness. Every obvious way to bring a
// session into view (restore the docked window, raise the buried one, add one
// for an unwatched run) looks right on screen and writes a new layout into a
// desk that every other device shares (DRY-101). So each desk check here reads
// what the daemon holds AND every PUT the page sent, rather than what rendered.
//
// Those desk checks pass against a shell with no links at all, which changes
// nothing by doing nothing. They are guards; the README names the mutation that
// makes them fail.
//
// Setup, ports and the discrimination recipe: see README.md.
import { chromium, type Browser, type Page } from "playwright";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { TOAST } from "./toast-dom.mjs";

const OFF = process.env.OFF_SHELL ?? "http://127.0.0.1:5410";
const OFF_API = process.env.OFF_API ?? "http://127.0.0.1:4410";
const OFF_SESSIONS = required("OFF_SESSIONS_DIR");
const SINGLE = process.env.SINGLE_SHELL ?? "http://127.0.0.1:5411";
const SINGLE_API = process.env.SINGLE_API ?? "http://127.0.0.1:4411";
const SINGLE_SESSIONS = required("SINGLE_SESSIONS_DIR");
const MULTI = process.env.MULTI_SHELL ?? "http://127.0.0.1:5412";
const MULTI_API = process.env.MULTI_API ?? "http://127.0.0.1:4412";
const MULTI_SESSIONS = process.env.MULTI_SESSIONS_DIR ?? "";
/** Where the `off` daemon's DRYDOCK_SWITCHYARD_URL points; this file serves it. */
const TRACKER_PORT = Number(process.env.STUB_TRACKER_PORT ?? 4416);
const PASSWORD = required("DRYDOCK_TEST_PASSWORD");
/** Unset skips the multi-user section, which needs Postgres. */
const PASSWORD_B = process.env.DRYDOCK_TEST_PASSWORD_B ?? "";

const UNAVAILABLE =
  "That link's session isn't available here. It has ended, or it isn't one you can see.";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} must be set. See scripts/verify/README.md.`);
    process.exit(2);
  }
  return value;
}

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, extra = ""): void {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "  ok  " : "FAIL  "}${name}${extra ? ` — ${extra}` : ""}`);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn: () => Promise<boolean>, ms = 8_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn().catch(() => false)) return true;
    await sleep(150);
  }
  return false;
}

// --- the daemon --------------------------------------------------------------

interface Daemon {
  api: string;
  shell: string;
  sessions: string;
  token?: string;
}

async function call(d: Daemon, route: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${d.api}${route}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(d.token ? { Authorization: `Bearer ${d.token}` } : {}),
    },
  });
}

async function login(d: Daemon, name: string, password: string): Promise<string> {
  const res = await call(d, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ name, password }),
  });
  const body = (await res.json()) as { token?: string };
  if (!body.token) throw new Error(`could not sign in as ${name}: ${JSON.stringify(body)}`);
  return body.token;
}

/** A session that prints `marker` once a second, so any attach can see it. */
async function spawn(d: Daemon, marker: string, extra: object = {}): Promise<string> {
  const res = await call(d, "/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      command: "/bin/sh",
      args: ["-c", `while :; do echo ${marker}; sleep 1; done`],
      cwd: "/tmp",
      title: marker,
      worktree: false,
      ...extra,
    }),
  });
  const body = (await res.json()) as { session?: { id: string } };
  if (!body.session) throw new Error(`spawn failed: ${JSON.stringify(body)}`);
  return body.session.id;
}

interface Listed {
  id: string;
  status: string;
}

async function listed(d: Daemon): Promise<Listed[]> {
  return ((await (await call(d, "/api/sessions")).json()) as { sessions: Listed[] }).sessions;
}

async function reap(d: Daemon): Promise<void> {
  for (const s of await listed(d)) {
    await call(d, `/api/sessions/${s.id}/kill`, { method: "POST" });
  }
  await call(d, "/api/workspace", { method: "DELETE" });
}

/** Raise a real gate, as the wrapped CLI would. Held open until answered. */
function raiseGate(d: Daemon, id: string, command: string): void {
  const meta = JSON.parse(fs.readFileSync(path.join(d.sessions, `${id}.json`), "utf8"));
  const key = meta?.env?.DRYDOCK_SESSION_KEY;
  void fetch(`${d.api}/hook/pretooluse`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-drydock-session": id,
      ...(typeof key === "string" ? { "x-drydock-key": key } : {}),
    },
    body: JSON.stringify({
      tool_name: "Bash",
      tool_input: { command },
      permission_mode: "default",
    }),
  }).catch(() => {});
}

// --- the desk ----------------------------------------------------------------

interface SeedWindow {
  id: string;
  minimized?: boolean;
  z?: number;
  extra?: object;
}

async function seedDesk(d: Daemon, layout: string, windows: SeedWindow[]): Promise<void> {
  await call(d, "/api/workspace", {
    method: "PUT",
    body: JSON.stringify({
      version: 2,
      layout,
      windows: windows.map((w, i) => ({
        x: 60 + i * 90,
        y: 40 + i * 40,
        w: 520,
        h: 340,
        z: w.z ?? 31 + i,
        minimized: w.minimized ?? false,
        kind: "terminal",
        id: w.id,
        type: "bash",
        title: "/bin/sh",
        repo: "tmp",
        ...w.extra,
      })),
    }),
  });
}

/** Key order is not meaning: Postgres reorders a jsonb payload's keys. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function deskOf(payload: { layout?: string; windows?: unknown[] } | null | undefined): string {
  return canonical({ layout: payload?.layout, windows: payload?.windows });
}

async function savedDesk(d: Daemon): Promise<string> {
  const body = (await (await call(d, "/api/workspace")).json()) as {
    workspace: { layout: string; windows: unknown[] } | null;
  };
  return deskOf(body.workspace);
}

/**
 * Watch a page's desk writes. Returns a check to run once the debounce (400ms)
 * has had time to fire: the daemon's copy and every PUT must equal `before`.
 */
async function guardDesk(d: Daemon, page: Page): Promise<(what: string) => Promise<void>> {
  const before = await savedDesk(d);
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().endsWith("/api/workspace")) {
      writes.push(deskOf(r.postDataJSON()));
    }
  });
  return async (what) => {
    await sleep(1_500);
    const after = await savedDesk(d);
    const changed = writes.filter((w) => w !== before).length;
    check(
      `${what}: the saved desk is unchanged`,
      after === before && changed === 0,
      `${changed} of ${writes.length} writes differed`,
    );
  };
}

// --- the page ----------------------------------------------------------------

const VIEW = ".frame[data-linked]";
const url = (d: Daemon, id: string): string => `${d.shell}/#session=${encodeURIComponent(id)}`;

async function viewShows(page: Page, marker: string): Promise<boolean> {
  return waitFor(async () => {
    const text = await page.locator(`${VIEW} .xterm-rows`).allTextContents();
    return text.join(" ").includes(marker);
  });
}

async function noteText(page: Page): Promise<string> {
  const note = page.locator(`${TOAST.note} .toast-text`);
  if (!(await waitFor(async () => (await note.count()) > 0))) return "";
  return (await note.first().textContent())?.trim() ?? "";
}

async function fresh(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  return context.newPage();
}

const focusInView = (page: Page): Promise<boolean> =>
  waitFor(() => page.evaluate(() => !!document.activeElement?.closest(".frame[data-linked]")), 4_000);

const backToDesk = (page: Page): Promise<void> =>
  page.click(".link-backdrop button", { timeout: 2_000 }).catch(() => {});

// --- the tracker the `off` daemon comments on --------------------------------

const comments: string[] = [];
const tracker = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method === "POST" && req.url?.endsWith("/comments")) {
      comments.push(String(JSON.parse(body).body));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});
await new Promise<void>((r) => tracker.listen(TRACKER_PORT, "127.0.0.1", r));

const off: Daemon = { api: OFF_API, shell: OFF, sessions: OFF_SESSIONS };
const browser = await chromium.launch();

try {
  const config = (await (await call(off, "/api/config")).json()) as {
    desk: { clearFinishedAfterMs: number };
  };
  const sweepMs = config.desk.clearFinishedAfterMs;
  if (!sweepMs || sweepMs > 15_000) {
    throw new Error(
      `the off daemon sweeps after ${sweepMs}ms; start it with DRYDOCK_CLEAR_FINISHED_AFTER_MS=6000`,
    );
  }
  await reap(off);

  // ------------------------------------------------------------- the desk ----
  for (const layout of ["float", "tile", "focus"]) {
    console.log(`\n(a) a fresh browser, ${layout} layout`);
    const buried = await spawn(off, `BURIED-${layout}`);
    const docked = await spawn(off, `DOCKED-${layout}`);
    const top = await spawn(off, `TOP-${layout}`);
    const run = await spawn(off, `RUN-${layout}`, { autonomous: true });
    await seedDesk(off, layout, [
      { id: buried, z: 31 },
      { id: docked, z: 32, minimized: true },
      { id: top, z: 33 },
    ]);
    for (const [what, id, marker] of [
      ["a buried window", buried, `BURIED-${layout}`],
      ["a docked window", docked, `DOCKED-${layout}`],
      ["an unwatched run", run, `RUN-${layout}`],
    ]) {
      const page = await fresh(browser);
      const unchanged = await guardDesk(off, page);
      await page.goto(url(off, id));
      check(`${what}: its terminal opens in view`, await viewShows(page, marker));
      check(`${what}: with the keyboard`, await focusInView(page));
      check(
        `${what}: the fragment is consumed`,
        await waitFor(async () => !page.url().includes("#")),
        page.url().replace(off.shell, ""),
      );
      // The terminal is what gets clicked next, and a click raises a window.
      await page.click(`${VIEW} .xterm-screen`, { timeout: 2_000 }).catch(() => {});
      await unchanged(`${what}, opened and clicked`);
      await backToDesk(page);
      await unchanged(`${what}, and put away`);
      await page.context().close();
    }
    await reap(off);
  }

  // ------------------------------------------------------ an open tab --------
  console.log("\n(b) a tab that is already open");
  {
    const first = await spawn(off, "OPEN-ONE");
    const second = await spawn(off, "OPEN-TWO");
    await seedDesk(off, "float", [{ id: first }, { id: second, minimized: true }]);
    const page = await fresh(browser);
    await page.goto(off.shell);
    await page.waitForSelector(".frame .xterm-rows");
    await page.evaluate(() => Object.assign(window, { __notReloaded: true }));
    const unchanged = await guardDesk(off, page);
    await page.goto(url(off, second));
    check("the link opens the session", await viewShows(page, "OPEN-TWO"));
    check(
      "without reloading the page",
      await page.evaluate(() => "__notReloaded" in window),
    );
    await page.goto(url(off, first));
    check("a second link moves the view", await viewShows(page, "OPEN-ONE"));
    check(
      "and leaves one view",
      (await page.locator(VIEW).count()) === 1 &&
        (await page.locator(".frame .xterm-rows").count()) === 1,
      `${await page.locator(".frame").count()} frames`,
    );
    await backToDesk(page);
    check("Back to desk closes it", (await page.locator(".link-backdrop").count()) === 0);
    await page.goto(url(off, first));
    check("the same link works a second time", await viewShows(page, "OPEN-ONE"));
    await page
      .click(`${VIEW} button[title="Back to desk"]`, { timeout: 2_000 })
      .catch(() => {});
    check(
      "the window's own minimize also just goes back",
      (await page.locator(".link-backdrop").count()) === 0 &&
        (await page.locator(".frame").count()) === 1,
    );
    await unchanged("an open tab");
    // A session younger than the last poll.
    const late = await spawn(off, "OPEN-LATE", { autonomous: true });
    await page.goto(url(off, late));
    check("a session newer than the last poll opens", await viewShows(page, "OPEN-LATE"));
    await page.click(`${VIEW} button[title="Close"]`, { timeout: 2_000 }).catch(() => {});
    await sleep(500);
    check(
      "closing a view of an unwatched run leaves the run alive",
      (await page.locator(".link-backdrop").count()) === 0 &&
        (await listed(off)).some((s) => s.id === late && s.status !== "exited"),
    );
    await page.context().close();
    await reap(off);
  }

  // ------------------------------------------------------------- gates -------
  console.log("\n(c) a waiting gate");
  {
    const windowed = await spawn(off, "SUPERVISED");
    const early = await spawn(off, "EARLY-RUN", { autonomous: true, ticket: "DRY-901" });
    const later = await spawn(off, "LATER-RUN", { autonomous: true, ticket: "DRY-902" });
    await seedDesk(off, "float", [{ id: windowed, minimized: true }]);
    raiseGate(off, early, "echo early-gate");
    await sleep(300);
    raiseGate(off, later, "echo later-gate");
    const page = await fresh(browser);
    const unchanged = await guardDesk(off, page);
    await page.goto(url(off, later));
    // The queue opens on the OLDEST gate by itself, so landing on the newer one
    // is something only the link can have done.
    const panel = page.locator(".rail .panel");
    check(
      "an unwatched run: the rail's panel is on the linked run's gate",
      await waitFor(async () => (await panel.textContent())?.includes("echo later-gate") ?? false),
    );
    check("and no terminal is opened over it", (await page.locator(VIEW).count()) === 0);
    await unchanged("a gated run");
    raiseGate(off, windowed, "echo window-gate");
    await page.goto(url(off, windowed));
    check("a supervised window: it opens in view", await viewShows(page, "SUPERVISED"));
    check(
      "with its permission prompt open",
      await waitFor(
        async () =>
          (await page.locator(VIEW).textContent())?.includes("echo window-gate") ?? false,
      ),
    );
    await unchanged("a gated window");
    await page.context().close();
    await reap(off);
  }

  // --------------------------------------------------------- workspaces ------
  console.log("\n(d) a workspace");
  {
    const agent = await spawn(off, "WS-AGENT");
    const shell = await spawn(off, "WS-SHELL", { companionOf: agent });
    await seedDesk(off, "float", [
      {
        id: agent,
        minimized: true,
        extra: { kind: "workspace", type: "agent", title: "workspace", shellId: shell },
      },
    ]);
    for (const [what, id] of [
      ["the agent's link", agent],
      ["the zsh's link", shell],
    ]) {
      const page = await fresh(browser);
      const unchanged = await guardDesk(off, page);
      await page.goto(url(off, id));
      check(
        `${what} opens the workspace, both panes`,
        (await viewShows(page, "WS-AGENT")) && (await viewShows(page, "WS-SHELL")),
      );
      await unchanged(what);
      await page.context().close();
    }
    await reap(off);
  }

  // ---------------------------------------------------- nothing to show ------
  console.log("\n(e) a session that is gone, or never was");
  {
    const gone = await spawn(off, "GONE");
    await call(off, `/api/sessions/${gone}/kill`, { method: "POST" });
    const answers: string[] = [];
    for (const [what, id] of [
      ["a killed session", gone],
      ["an id that never existed", "00000000-0000-4000-8000-000000000000"],
      ["markup for an id", '<img src=x onerror="window.__pwned=1">'],
      ["an empty id", ""],
    ]) {
      const page = await fresh(browser);
      await page.goto(url(off, id));
      const said = await noteText(page);
      answers.push(said);
      check(`${what}: a plain message`, said === UNAVAILABLE, JSON.stringify(said));
      check(
        `${what}: no view, and nothing injected`,
        (await page.locator(".link-backdrop").count()) === 0 &&
          !(await page.evaluate(() => "__pwned" in window)),
      );
      await page.context().close();
    }
    check("they all read the same", new Set(answers).size === 1);
  }

  // -------------------------------------------- the run-end comment, ended ---
  console.log("\n(f) the run-end comment's link, on a run that has exited");
  {
    const id = await spawn(off, "DONE-RUN", {
      autonomous: true,
      ticket: "DRY-903",
      args: ["-c", "echo DONE-RUN"],
    });
    await waitFor(async () => comments.some((c) => c.includes(id)));
    const line = comments
      .find((c) => c.includes(id))
      ?.split("\n")
      .find((l) => l.startsWith("Drydock: "));
    check(
      "the comment links to the session",
      line === `Drydock: ${off.shell}/#session=${id}`,
      line ?? "no Drydock line",
    );
    const page = await fresh(browser);
    await page.goto(line?.slice("Drydock: ".length) ?? off.shell);
    check("following it shows the exited run's output", await viewShows(page, "DONE-RUN"));
    // Past the sweep delay: what somebody is reading must not clear itself.
    await sleep(sweepMs + 4_000);
    check(
      "which the sweep leaves alone while it is being read",
      (await listed(off)).some((s) => s.id === id) && (await viewShows(page, "DONE-RUN")),
    );
    await backToDesk(page);
    check(
      "and takes once it is put away",
      await waitFor(async () => !(await listed(off)).some((s) => s.id === id), sweepMs + 8_000),
    );
    await page.context().close();
    await reap(off);
  }

  // ------------------------------------------------------- sign-in, single ---
  console.log("\n(g) through the sign-in step, single account");
  {
    const single: Daemon = { api: SINGLE_API, shell: SINGLE, sessions: SINGLE_SESSIONS };
    single.token = await login(single, "owner", PASSWORD);
    await reap(single);
    const id = await spawn(single, "SIGNIN-RUN", { autonomous: true });
    const page = await fresh(browser);
    await page.goto(url(single, id));
    await page.waitForSelector(".gate .card");
    check("the link waits on the login view, still in the URL", page.url().includes(id));
    await page.fill('.gate input[type="password"]', PASSWORD);
    await page.click(".gate .go");
    check("and lands on the session after signing in", await viewShows(page, "SIGNIN-RUN"));
    await page.context().close();
    await reap(single);
  }

  // -------------------------------------------------------- multi-user -------
  if (!PASSWORD_B) {
    console.log("\n(h) multi-user SKIPPED: DRYDOCK_TEST_PASSWORD_B is unset");
  } else {
    console.log("\n(h) multi-user: not yours reads like gone; the desk on the database tier");
    const alice: Daemon = { api: MULTI_API, shell: MULTI, sessions: MULTI_SESSIONS };
    alice.token = await login(alice, "owner", PASSWORD);
    // Asked for only when it is missing: creating a name that exists makes this
    // daemon treat its accounts store as unreachable for a while.
    const accounts = (await (await call(alice, "/api/users")).json()) as {
      users: { name: string }[];
    };
    if (!accounts.users.some((u) => u.name === "colleague")) {
      await call(alice, "/api/users", {
        method: "POST",
        body: JSON.stringify({ name: "colleague", password: PASSWORD_B }),
      });
    }
    const bob: Daemon = { ...alice, token: await login(alice, "colleague", PASSWORD_B) };
    await reap(alice);
    await reap(bob);
    const hidden = await spawn(alice, "PRIVATE-RUN", { autonomous: true });
    const shared = await spawn(alice, "PUBLIC-RUN", { autonomous: true, visibility: "public" });
    const mine = await spawn(bob, "BOBS-WINDOW");
    await seedDesk(bob, "float", [{ id: mine, minimized: true }]);

    const page = await fresh(browser);
    const unchanged = await guardDesk(bob, page);
    await page.goto(url(bob, mine));
    await page.waitForSelector(".gate .card");
    await page.click(".gate .link").catch(() => {});
    await page.fill('.gate input[autocomplete="username"]', "colleague");
    await page.fill('.gate input[type="password"]', PASSWORD_B);
    await page.click(".gate .go");
    check("B signs in through a link to B's own session", await viewShows(page, "BOBS-WINDOW"));
    await unchanged("the database tier");
    await backToDesk(page);
    await page.goto(url(bob, hidden));
    const theirs = await noteText(page);
    check("A's private run: the same plain message", theirs === UNAVAILABLE, JSON.stringify(theirs));
    check("and nothing of it on screen", !(await page.content()).includes("PRIVATE-RUN"));
    await page.goto(url(bob, shared));
    check("A's public run opens", await viewShows(page, "PUBLIC-RUN"));
    check("and clears the old message", (await page.locator(TOAST.note).count()) === 0);
    await unchanged("somebody else's public run");
    await page.context().close();
    await reap(alice);
    await reap(bob);
  }
} finally {
  await browser.close();
  tracker.close();
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
