import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { planLanternWin, type Drive } from "../src/modules/play-rules.ts";
import { buildConsole } from "./build-console.ts";
import { createConsoleServer } from "./serve-console.ts";

const temporaryRoot = mkdtempSync(join(tmpdir(), "cgp-lantern-"));
mkdirSync(join(temporaryRoot, "store"));
mkdirSync(join(temporaryRoot, "staging"));
const screenshotPath = join(temporaryRoot, "lantern-court-console.png");
const savePath = join(temporaryRoot, "project.save.json");
const committedShot = new URL("../docs/games/lantern-court-console.png", import.meta.url);
const committedShotMtime = statSync(committedShot).mtimeMs;
const server = createConsoleServer({
  storeDirectory: join(temporaryRoot, "store"),
  stagingDirectory: join(temporaryRoot, "staging"),
  profilePath: join(temporaryRoot, "project.json"),
  lockPath: join(temporaryRoot, "project.cgp.lock.json"),
});
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });

function direction(drive: Drive): string {
  if (drive.vx === 1 && drive.vy === 0) return "east";
  if (drive.vx === -1 && drive.vy === 0) return "west";
  if (drive.vx === 0 && drive.vy === 1) return "south";
  if (drive.vx === 0 && drive.vy === -1) return "north";
  if (drive.vx === 0 && drive.vy === 0) return "wait";
  throw new Error("Lantern plan produced a drive the console cannot click.");
}

async function tones(page: Page): Promise<number[]> {
  return page.evaluate(() => (window as unknown as { __cgpTones: number[] }).__cgpTones.slice());
}

async function pixel(page: Page, x: number, y: number): Promise<[number, number, number]> {
  return page.evaluate(([sx, sy]) => {
    const canvas = document.querySelector<HTMLCanvasElement>("#lantern-board");
    const context = canvas?.getContext("2d");
    if (!context) return [0, 0, 0];
    const data = context.getImageData(sx, sy, 1, 1).data;
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0];
  }, [x, y] as [number, number]);
}

try {
  await buildConsole();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Lantern console server did not bind a TCP port.");
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.addInitScript(() => {
    const heard: number[] = [];
    (window as unknown as { __cgpTones: number[] }).__cgpTones = heard;
    const original = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function () {
      const oscillator = original.call(this);
      const start = oscillator.start.bind(oscillator);
      oscillator.start = (...args: Parameters<OscillatorNode["start"]>) => {
        heard.push(oscillator.frequency.value);
        return start(...args);
      };
      return oscillator;
    };
  });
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
  const playerAtStart = await pixel(page, 90, 90);
  assert.deepEqual(playerAtStart, [126, 224, 255], "player glyph");
  await page.locator('[data-action="lantern-move"][data-dir="north"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 1" }).waitFor({ timeout: 10000 });
  await page.locator("#lantern-audio", { hasText: "130 Hz" }).waitFor();
  assert.deepEqual(await tones(page), [130]);
  assert.deepEqual(await pixel(page, 90, 90), [126, 224, 255], "north is a wall");
  await page.locator('[data-action="lantern-move"][data-dir="west"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 2" }).waitFor();
  assert.deepEqual(await tones(page), [130, 130]);
  await page.locator('[data-action="lantern-move"][data-dir="east"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 3" }).waitFor();
  await page.locator("#lantern-audio", { hasText: "440 Hz" }).waitFor();
  assert.deepEqual(await pixel(page, 150, 90), [126, 224, 255], "east moved the player");
  await page.locator('[data-action="lantern-move"][data-dir="south"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 4" }).waitFor();
  await page.locator('[data-action="lantern-move"][data-dir="wait"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 5" }).waitFor();
  assert.deepEqual(await pixel(page, 150, 90), [126, 224, 255], "wait did not move the player");
  await page.locator('[data-action="lantern-save"]').click();
  await page.locator("#lantern-note", { hasText: "beside the project profile" }).waitFor();
  assert.equal(existsSync(savePath), true);
  const savedTick = JSON.parse(readFileSync(savePath, "utf8")) as { slices: unknown[] };
  assert.ok(savedTick.slices.length > 0);
  await page.locator('[data-action="lantern-move"][data-dir="wait"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 6" }).waitFor();
  await page.locator('[data-action="lantern-restore"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 5" }).waitFor({ timeout: 10000 });
  await page.locator("#lantern-note", { hasText: "Restored" }).waitFor();
  await page.screenshot({ path: screenshotPath, fullPage: true });
  await page.reload();
  await page.locator("#runtime-state[data-state='active']").waitFor({ timeout: 20000 });
  await page.locator('.nav-button[data-view="play"]').click();
  await page.locator('[data-control="lantern-profile"]').selectOption("lantern");
  await page.locator('.lantern-actions [data-action="launch-lantern"]').first().click();
  await page.locator("#lantern-phase", { hasText: "Playing" }).waitFor({ timeout: 20000 });
  await page.locator("#lantern-tick", { hasText: "Tick 0" }).waitFor();
  await page.locator('[data-action="lantern-restore"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 5" }).waitFor({ timeout: 10000 });
  await page.locator('[data-action="shutdown"]').click();
  await page.locator("#lantern-phase", { hasText: "Stopped" }).waitFor();
  assert.equal(await page.locator('[data-action="lantern-move"][data-dir="north"]').isDisabled(), true);
  await page.locator('[data-control="lantern-profile"]').selectOption("lantern");
  await page.locator('.lantern-actions [data-action="launch-lantern"]').first().click();
  await page.locator("#lantern-tick", { hasText: "Tick 0" }).waitFor({ timeout: 20000 });
  await page.locator('[data-action="launch-lantern"]').nth(1).click();
  await page.locator("#lantern-tick", { hasText: "Tick 0" }).waitFor();
  const beforeSilent = (await tones(page)).length;
  await page.locator('[data-control="lantern-profile"]').selectOption("lantern-silent");
  await page.locator('.lantern-actions [data-action="launch-lantern"]').first().click();
  await page.locator("#lantern-phase", { hasText: "Playing" }).waitFor({ timeout: 20000 });
  await page.locator('[data-action="lantern-move"][data-dir="east"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 1" }).waitFor();
  await page.locator("#lantern-audio", { hasText: "No tone module" }).waitFor();
  assert.equal((await tones(page)).length, beforeSilent, "a missing tone service must not start an oscillator");
  await page.locator('[data-control="lantern-profile"]').selectOption("lantern-still");
  await page.locator('.lantern-actions [data-action="launch-lantern"]').first().click();
  await page.locator("#lantern-tick", { hasText: "Tick 0" }).waitFor({ timeout: 20000 });
  await page.locator("#lantern-phase", { hasText: "Playing" }).waitFor();
  const warden = await pixel(page, 330, 330);
  assert.deepEqual(warden, [212, 93, 93], "still warden");
  await page.locator('[data-action="lantern-move"][data-dir="east"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 1" }).waitFor();
  assert.deepEqual(await pixel(page, 330, 330), [212, 93, 93], "still warden did not patrol");
  const beforeClash = (await tones(page)).length;
  await page.locator('[data-control="lantern-profile"]').selectOption("lantern-clash");
  await page.locator('.lantern-actions [data-action="launch-lantern"]').first().click();
  await page.locator("#lantern-phase", { hasText: "Refused" }).waitFor({ timeout: 20000 });
  await page.locator("#lantern-note", { hasText: "play.motion" }).waitFor();
  assert.equal((await tones(page)).length, beforeClash);
  await page.locator('[data-control="lantern-profile"]').selectOption("lantern");
  await page.locator('.lantern-actions [data-action="launch-lantern"]').first().click();
  await page.locator("#lantern-phase", { hasText: "Playing" }).waitFor({ timeout: 20000 });
  let tick = 0;
  for (const drive of planLanternWin()) {
    tick += 1;
    await page.locator('[data-action="lantern-move"][data-dir="' + direction(drive) + '"]').click();
    await page.locator("#lantern-tick", { hasText: "Tick " + tick }).waitFor({ timeout: 10000 });
  }
  await page.locator("#lantern-phase", { hasText: "Escaped" }).waitFor({ timeout: 20000 });
  await page.locator("#lantern-audio", { hasText: "880 Hz" }).waitFor();
  assert.ok((await tones(page)).includes(880));
  assert.equal(await page.locator('[data-action="lantern-move"][data-dir="north"]').isDisabled(), true);
  assert.equal(statSync(committedShot).mtimeMs, committedShotMtime);
  assert.equal(existsSync(screenshotPath), true);
  assert.deepEqual(errors, []);
  console.log("Lantern Court exercised every named play control, observed oscillator frequencies, and left the source tree untouched.");
} finally {
  await browser.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(temporaryRoot, { recursive: true, force: true });
}
