// The ticket panel says who else can watch (DRY-106).
//
// "Private" on this desk hides a run from other accounts, not from the holder of
// a read token, so the panel has to say so where the run is started. A browser,
// because the claim is about what a person reads there: absent with no tokens,
// present in BOTH postures with auth on (`single` never draws `Shared`, so a note
// hung on that control would be missing from production), and Spawn Agent still
// inside the panel with the extra line in it (DRY-74).
//
// Rig: the DRY-27 one in the README, with a token file per daemon:
//   (cd daemon && node --import tsx ../scripts/verify/read-token-note.mts)
// SINGLE_TOKENS / MULTI_TOKENS are the DRYDOCK_ACCESS_TOKENS_FILE each daemon was
// started with; this writes and removes them, so never point them at a real one.
import * as fs from "node:fs";
import { chromium, type Page } from "playwright";
import { hashToken, newReadToken, writeTokenFile } from "../../daemon/src/auth/access-token-file.js";

const need = (name: string): string => {
  const value = process.env[name];
  if (value) return value;
  console.error(`${name} must be set. See scripts/verify/README.md.`);
  process.exit(2);
};
const PASSWORD = need("DRYDOCK_TEST_PASSWORD");
const RIGS = [
  { mode: "single", shell: process.env.SINGLE_SHELL ?? "http://127.0.0.1:5394", file: need("SINGLE_TOKENS") },
  { mode: "multi", shell: process.env.MULTI_SHELL ?? "http://127.0.0.1:5393", file: need("MULTI_TOKENS") },
];
const TICKET = process.env.TICKET ?? "ARGY-89";
/** Optional: where to leave `<mode>.png` of the panel's lower half. */
const SHOTS = process.env.SHOTS;
const NOTE = "Runs on this ticket can also be watched from: switchyard";

let failures = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openPanel(page: Page): Promise<void> {
  for (const g of await page.locator(".grp").all()) {
    await g.click();
    await sleep(120);
  }
  for (const e of await page.locator(".row.epic:not(.ghost)").all()) {
    await e.click();
    await sleep(250);
  }
  await page.locator(".row:not(.epic)").filter({ hasText: TICKET }).first().click();
  await page.waitForSelector("button.send", { timeout: 8000 });
  await sleep(500);
}

const note = async (page: Page): Promise<string | null> =>
  (await page.locator(".panel .watched").count())
    ? ((await page.locator(".panel .watched").textContent()) ?? "").trim()
    : null;

const browser = await chromium.launch();
try {
  for (const { mode, shell, file } of RIGS) {
    console.log(`\n${mode}`);
    fs.rmSync(file, { force: true });
    const context = await browser.newContext({
      viewport: { width: 1500, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await page.goto(shell);
    await page.waitForSelector(".gate .card input[type=password]");
    const name = page.locator(".gate .card input:not([type=password])");
    if (await name.count()) await name.first().fill("magos");
    await page.fill(".gate .card input[type=password]", PASSWORD);
    await page.keyboard.press("Enter");
    await page.waitForSelector(".topbar");
    await openPanel(page);
    check("no token file, no note", (await note(page)) === null, String(await note(page)));

    writeTokenFile(file, [
      {
        name: "switchyard",
        audience: "read",
        sha256: hashToken(newReadToken()),
        createdAt: Date.now(),
        expiresAt: null,
      },
    ]);
    // No reload: the token is issued while the desk is open, as it would be.
    await page.click(".panel .cancel");
    await page.locator(".row:not(.epic)").filter({ hasText: TICKET }).first().click();
    await page.waitForSelector("button.send", { timeout: 8000 });
    await sleep(500);
    check("with one, the panel names who can watch in a tab already open", (await note(page)) === NOTE, String(await note(page)));

    const shared = page.locator(".panel label.autotoggle", { hasText: "Shared" });
    if (mode === "multi") {
      const title = (await shared.getAttribute("title")) ?? "";
      check("and so does the Shared tooltip", title.includes(NOTE), title.slice(-80));
    } else {
      check("where there is no Shared to say it beside", (await shared.count()) === 0);
    }
    const panel = await page.locator(".panel").boundingBox();
    const send = await page.locator("button.send").boundingBox();
    check(
      "Spawn Agent is still inside the panel",
      !!panel && !!send && send.y + send.height <= panel.y + panel.height + 1,
    );
    if (SHOTS) {
      // From the prompt down: above it are this host's paths.
      const prompt = await page.locator(".panel textarea.prompt").boundingBox();
      const { x, y, width, height } = panel!;
      const top = prompt!.y - 24;
      const clip = { x, y: top, width, height: y + height - top };
      await page.screenshot({ path: `${SHOTS}/${mode}.png`, clip });
    }
    await context.close();
    fs.rmSync(file, { force: true });
  }
} finally {
  await browser.close();
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
