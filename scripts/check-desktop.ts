/**
 * Launches the Electron shell and drives the native window.
 * A passing run is a window observation, not a Windows installation.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, type Page } from "playwright";
import { writeBlankProject } from "../apps/desktop/projects.ts";
import { buildConsole } from "./build-console.ts";

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), "..");

if (process.platform === "linux" && !process.env.DISPLAY && !process.env.CGP_DESKTOP_XVFB) {
  const child = spawnSync("xvfb-run", ["-a", process.execPath, "--experimental-strip-types", here], {
    stdio: "inherit",
    env: { ...process.env, CGP_DESKTOP_XVFB: "1" },
  });
  process.exit(child.status ?? 1);
}

const require = createRequire(import.meta.url);
const executablePath = require("electron") as string;
const temporary = mkdtempSync(join(tmpdir(), "cgp-desktop-"));
const userData = join(temporary, "user");
const alphaDir = join(temporary, "alpha");
const betaDir = join(temporary, "beta");
mkdirSync(userData);
mkdirSync(alphaDir);
mkdirSync(betaDir);
const alpha = writeBlankProject(alphaDir);
const beta = writeBlankProject(betaDir);
writeFileSync(join(userData, "settings.json"), JSON.stringify({
  width: 1280,
  height: 800,
  maximized: false,
  lastProject: alpha.directory,
  recents: [alpha.directory],
}) + "\n");

await buildConsole();
const built = spawnSync(process.execPath, ["--experimental-strip-types", join(root, "scripts/build-desktop.ts")], {
  cwd: root,
  stdio: "inherit",
});
if (built.status !== 0) process.exit(built.status ?? 1);

let windowManager: ReturnType<typeof spawn> | undefined;
if (process.platform === "linux") {
  const which = spawnSync("which", ["openbox"], { encoding: "utf8" });
  if (which.status === 0) {
    windowManager = spawn("openbox", [], { stdio: "ignore" });
    process.env.CGP_DESKTOP_WM = "1";
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
  }
}
process.on("exit", () => windowManager?.kill());

const app = await electron.launch({
  executablePath,
  cwd: root,
  args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu", join(root, "dist/desktop/main.cjs")],
  timeout: 60000,
  env: {
    ...process.env,
    CGP_DESKTOP_E2E: "1",
    CGP_DESKTOP_USER_DATA: userData,
    CGP_DESKTOP_NO_SANDBOX: "1",
    CGP_DESKTOP_DISABLE_GPU: "1",
  },
});

async function finish(application: ElectronApplication): Promise<void> {
  if (application.process().exitCode !== null) return;
  await application.close();
}

try {
  const page = await app.firstWindow();
  await page.waitForSelector(".nav-button", { timeout: 30000 });
  await page.waitForFunction(() => typeof (window as Window & { __cgpDesktopShutdownComposition?: unknown }).__cgpDesktopShutdownComposition === "function");
  const title = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle() ?? "");
  assert.match(title, /CGP/);
  const menus = await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu()?.items ?? [];
    const file = items.find((item) => item.label === "File");
    const view = items.find((item) => item.label === "View");
    return {
      labels: items.map((item) => item.label),
      file: file?.submenu?.items.map((item) => item.label) ?? [],
      view: view?.submenu?.items.map((item) => item.label) ?? [],
    };
  });
  assert.ok(menus.labels.includes("File") && menus.labels.includes("View") && menus.labels.includes("Help"), menus.labels.join(","));
  assert.ok(menus.file.includes("New Project…") && menus.file.includes("Open Project…") && menus.file.includes("Quit"));
  assert.ok(menus.view.includes("Minimize") && menus.view.includes("Maximize") && menus.view.includes("Restore"));
  const isolated = await page.evaluate(() => typeof (window as unknown as { require?: unknown }).require);
  assert.equal(isolated, "undefined");
  const sized = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) throw new Error("No desktop window.");
    win.setContentSize(1100, 720);
    return win.getContentSize();
  });
  assert.deepEqual(sized, [1100, 720]);
  const frame = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) throw new Error("No desktop window.");
    win.minimize();
    const minimized = win.isMinimized();
    if (minimized) win.restore();
    win.maximize();
    const maximized = win.isMaximized();
    if (maximized) win.unmaximize();
    win.restore();
    return { minimized, maximized, restored: !win.isMinimized() && !win.isMaximized() };
  });
  const expectWindowManager = process.platform !== "linux" || process.env.CGP_DESKTOP_WM === "1";
  if (expectWindowManager) {
    assert.equal(frame.minimized, true);
    assert.equal(frame.maximized, true);
    assert.equal(frame.restored, true);
  } else {
    console.log("desktop frame without a window manager: " + JSON.stringify(frame));
  }
  const status = await page.evaluate(async () => {
    const response = await fetch("/api/status");
    return await response.json() as { profilePath?: string | null };
  });
  assert.equal(status.profilePath, alpha.profilePath);
  const shot = join(temporary, "studio.png");
  await page.screenshot({ path: shot });
  copyFileSync(shot, "/tmp/cgp-desktop-studio.png");
  await app.evaluate(async (_electron, directory) => {
    const hook = (globalThis as { __cgpTest?: { openProject: (dir: string) => Promise<void> } }).__cgpTest;
    if (!hook) throw new Error("Desktop project hook is missing.");
    await hook.openProject(directory);
  }, beta.directory);
  await page.waitForSelector(".nav-button", { timeout: 30000 });
  const opened = await page.evaluate(async () => {
    const response = await fetch("/api/project");
    return await response.json() as { profilePath?: string; profile?: { name?: string; modules?: unknown[] } | null };
  });
  assert.equal(opened.profilePath, beta.profilePath);
  assert.equal(opened.profile?.name, "beta");
  assert.deepEqual(opened.profile?.modules ?? [], []);
  await armShutdown(page, true);
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]?.close(); });
  await page.waitForFunction(() => ((window as Window & { __order?: string[] }).__order ?? []).length > 0);
  assert.deepEqual(await page.evaluate(() => (window as Window & { __order?: string[] }).__order), ["shutdown"]);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
  await armShutdown(page, false);
  const exitCode = new Promise<number>((resolveExit) => {
    app.process().once("exit", (code) => resolveExit(code ?? 0));
  });
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]?.close(); });
  assert.equal(await exitCode, 0);
  console.log("CGP desktop window check passed. Screenshot: /tmp/cgp-desktop-studio.png");
  windowManager?.kill();
} catch (error) {
  console.error(error);
  windowManager?.kill();
  await finish(app).catch(() => undefined);
  process.exitCode = 1;
}

async function armShutdown(page: Page, fail: boolean): Promise<void> {
  await page.evaluate((shouldFail) => {
    const bridge = window as Window & {
      __order?: string[];
      __failShutdown?: boolean;
      __cgpDesktopShutdownComposition?: () => Promise<void>;
      __cgpDesktopReleaseSession?: () => Promise<void>;
    };
    bridge.__order = [];
    bridge.__failShutdown = shouldFail;
    bridge.__cgpDesktopShutdownComposition = async () => {
      bridge.__order?.push("shutdown");
      if (bridge.__failShutdown) throw new Error("composition still running");
    };
    bridge.__cgpDesktopReleaseSession = async () => {
      bridge.__order?.push("release");
    };
  }, fail);
}
