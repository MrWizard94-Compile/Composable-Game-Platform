/**
 * Opens the CMSP Player window on a sealed export.
 * A passing run is a Linux window observation, not a Windows executable and not a physical install.
 * CGP_DESKTOP_NO_SANDBOX stays unset. Root launches pass Electron's own --no-sandbox argv, the same way the desktop check does.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";
import { buildReleasePackage } from "../src/packages/release-pipeline.ts";
import { removeOwnedTree } from "../src/packages/owned-tree.ts";
import { writeYardExport } from "../src/modules/player-fixture.ts";

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), "..");
const bundledLibs = "/tmp/cgp-root/usr/lib/x86_64-linux-gnu";
if (process.platform === "linux" && existsSync(join(bundledLibs, "libgtk-3.so.0"))) {
  const current = process.env.LD_LIBRARY_PATH ?? "";
  if (!current.split(":").includes(bundledLibs)) {
    process.env.LD_LIBRARY_PATH = current ? bundledLibs + ":" + current : bundledLibs;
  }
}

if (process.platform === "linux" && !process.env.DISPLAY && !process.env.CGP_PLAYER_XVFB) {
  const child = spawnSync("xvfb-run", ["-a", process.execPath, "--experimental-strip-types", here], {
    stdio: "inherit",
    env: { ...process.env, CGP_PLAYER_XVFB: "1" },
  });
  process.exit(child.status ?? 1);
}

assert.notEqual(process.env.CGP_DESKTOP_NO_SANDBOX, "1");

const require = createRequire(import.meta.url);
const executablePath = require("electron") as string;
const temporary = mkdtempSync(join(tmpdir(), "cgp-player-"));
const evidence = join(root, "dist/player-evidence");
let primary: unknown;
try {
const userData = join(temporary, "user");
const refusedDir = join(temporary, "refused");
const yardDir = join(temporary, "yard");
mkdirSync(userData);
mkdirSync(refusedDir);
writeFileSync(join(refusedDir, "cgp-export.json"), "{}\n");
writeFileSync(join(refusedDir, "scene.json"), "{}\n");

const shellStage = join(temporary, "shell-stage");
await buildReleasePackage({
  sourceDirectory: join(root, "src/modules/org.cgp.runtime-shell"),
  releaseDirectory: join(temporary, "shell-release"),
  stagingDirectory: shellStage,
});
writeYardExport(yardDir, {
  module: new Uint8Array(readFileSync(join(shellStage, "module.mjs"))),
  manifest: new Uint8Array(readFileSync(join(shellStage, "manifest.json"))),
});

const built = spawnSync(process.execPath, ["--experimental-strip-types", join(root, "scripts/build-player.ts")], {
  cwd: root,
  stdio: "inherit",
});
if (built.status !== 0) throw new Error("Player build exited " + String(built.status ?? 1));

mkdirSync(evidence, { recursive: true });

const electronArgs = (exportDir: string) => {
  const args = [join(root, "dist/player/main.cjs"), "--export", exportDir];
  if (process.platform === "linux") args.unshift("--ozone-platform=x11", "--disable-gpu");
  if (typeof process.getuid === "function" && process.getuid() === 0) args.unshift("--no-sandbox", "--disable-setuid-sandbox");
  return args;
};

const env = {
  ...process.env,
  CGP_PLAYER_USER_DATA: userData,
};

async function launch(exportDir: string) {
  return electron.launch({
    executablePath,
    cwd: root,
    args: electronArgs(exportDir),
    timeout: 60000,
    env,
  });
}

const refused = await launch(refusedDir);
try {
  const page = await refused.firstWindow();
  await page.waitForSelector("#status", { timeout: 20000 });
  await page.waitForFunction(() => /refused|integrity|invalid|Export/i.test(document.querySelector("#status")?.textContent ?? ""));
  const runDisabled = await page.locator("#run").isDisabled();
  assert.equal(runDisabled, true);
  await page.screenshot({ path: join(evidence, "player-refused.png") });
  const title = await refused.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle() ?? "");
  assert.equal(title, "CMSP Player");
} finally {
  if (refused.process().exitCode === null) await refused.close();
}

const app = await launch(yardDir);
try {
  const page = await app.firstWindow();
  await page.waitForSelector("#run", { timeout: 20000 });
  await page.waitForFunction(() => (document.querySelector("#status")?.textContent ?? "").includes("Nothing has been imported"));
  const trustBefore = await page.textContent("#trust");
  assert.match(trustBefore ?? "", /Run imports/);
  await page.screenshot({ path: join(evidence, "player-before-run.png") });
  await page.click("#run");
  await page.waitForFunction(() => /Tick/.test(document.querySelector("#status")?.textContent ?? ""));
  await page.waitForFunction(() => /Hz/.test(document.querySelector("#audio")?.textContent ?? ""));
  const trust = await page.textContent("#trust");
  assert.match(trust ?? "", /not a sandbox/);
  await page.screenshot({ path: join(evidence, "player.png") });
  await page.click("#pause");
  await page.waitForFunction(() => /paused/.test(document.querySelector("#status")?.textContent ?? ""));
  await page.click("#board");
  await page.keyboard.press("d");
  await page.waitForFunction(() => /x 16/.test(document.querySelector("#status")?.textContent ?? ""));
  await page.screenshot({ path: join(evidence, "player-moved.png") });
  await page.click("#freeze");
  await page.waitForFunction(() => document.querySelector("#freeze")?.getAttribute("aria-pressed") === "true");
  const frozen = await page.textContent("#status");
  await page.keyboard.press("d");
  await page.waitForTimeout(300);
  assert.equal(await page.textContent("#status"), frozen);
  await page.click("#freeze");
  await page.click("#save");
  await page.waitForFunction(() => /held by the player|Save/.test(document.querySelector("#status")?.textContent ?? ""));
  await page.keyboard.press("d");
  await page.waitForFunction(() => /x 32/.test(document.querySelector("#status")?.textContent ?? ""));
  await page.click("#restore");
  await page.waitForFunction(() => /x 16/.test(document.querySelector("#status")?.textContent ?? ""));
  await page.click("#restart");
  await page.waitForFunction(() => /x 0/.test(document.querySelector("#status")?.textContent ?? ""));
  await page.click("#poll");
  await page.waitForFunction(() => /No gamepad/.test(document.querySelector("#audio")?.textContent ?? ""));
  const prefs = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const contents = win?.webContents as { getLastWebPreferences?: () => { sandbox?: boolean } } | undefined;
    return { title: win?.getTitle() ?? "", sandbox: contents?.getLastWebPreferences?.().sandbox ?? null };
  });
  assert.equal(prefs.title, "CMSP Player");
  if (prefs.sandbox !== null) assert.equal(prefs.sandbox, true);
  console.log("player window " + JSON.stringify(prefs));
  await page.click("#stop").catch(() => undefined);
} finally {
  if (app.process().exitCode === null) await app.close().catch(() => undefined);
}
} catch (error) {
  primary = error;
} finally {
  let cleanup: unknown;
  try {
    removeOwnedTree(temporary);
  } catch (error) {
    cleanup = error;
  }
  if (primary) {
    if (cleanup) console.error(cleanup);
    throw primary;
  }
  if (cleanup) throw cleanup;
}

console.log("CMSP player window observed. Evidence: " + evidence);
