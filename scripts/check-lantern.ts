import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { buildConsole } from "./build-console.ts";
import { createConsoleServer } from "./serve-console.ts";

const temporaryRoot = mkdtempSync(join(tmpdir(), "cgp-lantern-"));
mkdirSync(join(temporaryRoot, "store"));
mkdirSync(join(temporaryRoot, "staging"));
const server = createConsoleServer({
  storeDirectory: join(temporaryRoot, "store"),
  stagingDirectory: join(temporaryRoot, "staging"),
  profilePath: join(temporaryRoot, "project.json"),
  lockPath: join(temporaryRoot, "project.cgp.lock.json"),
});
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
try {
  await buildConsole();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Lantern console server did not bind a TCP port.");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("http://127.0.0.1:" + address.port + "/");
  await page.locator("#runtime-state[data-state='active']").waitFor({ timeout: 20000 });
  await page.locator('.nav-button[data-view="play"]').click();
  await page.locator("#lantern-board").waitFor();
  await page.locator('[data-control="lantern-profile"]').selectOption("lantern");
  await page.locator('.lantern-actions [data-action="launch-lantern"]').first().click();
  await page.locator("#lantern-phase", { hasText: "Playing" }).waitFor({ timeout: 20000 });
  await page.locator("#lantern-tick", { hasText: "Tick 0" }).waitFor();
  await page.locator('[data-action="lantern-move"][data-dir="east"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 1" }).waitFor({ timeout: 10000 });
  await page.locator("#lantern-audio", { hasText: "Hz" }).waitFor();
  await page.screenshot({ path: join(temporaryRoot, "lantern-court-console.png"), fullPage: true });
  mkdirSync(new URL("../docs/games/", import.meta.url), { recursive: true });
  copyFileSync(join(temporaryRoot, "lantern-court-console.png"), new URL("../docs/games/lantern-court-console.png", import.meta.url));
  await page.locator('[data-control="lantern-profile"]').selectOption("lantern-clash");
  await page.locator('.lantern-actions [data-action="launch-lantern"]').first().click();
  await page.locator("#lantern-phase", { hasText: "Refused" }).waitFor({ timeout: 20000 });
  await page.locator("#lantern-note", { hasText: "play.motion" }).waitFor();
  assert.deepEqual(errors, []);
  console.log("Lantern Court console controls advanced a real step and refused two wardens.");
} finally {
  await browser.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
