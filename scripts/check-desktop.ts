/**
 * Launches the Electron shell and drives the native window.
 * A passing run is a window observation, not a Windows installation.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const evidence = join(root, "dist/desktop-evidence");
mkdirSync(evidence, { recursive: true });

let windowManager: ReturnType<typeof spawn> | undefined;
if (process.platform === "linux") {
  const which = spawnSync("which", ["openbox"], { encoding: "utf8" });
  if (which.status === 0) {
    if (spawnSync("which", ["xprop"]).status !== 0) {
      throw new Error("openbox is installed but xprop is not. Refusing to skip minimize verification.");
    }
    windowManager = spawn("openbox", ["--sm-disable"], { stdio: "ignore" });
    let wmFailed = false;
    windowManager.once("error", () => {
      wmFailed = true;
    });
    const started = Date.now();
    let ready = false;
    while (Date.now() - started < 5000) {
      if (wmFailed || windowManager.exitCode !== null) {
        throw new Error("openbox exited before it claimed the display (" + String(windowManager.exitCode) + ").");
      }
      const probe = spawnSync("xprop", ["-root", "_NET_SUPPORTING_WM_CHECK"], { encoding: "utf8" });
      if (probe.status === 0 && /0x[0-9a-f]+/i.test(probe.stdout) && !/not found/i.test(probe.stdout)) {
        ready = true;
        break;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    if (!ready) throw new Error("openbox did not claim the X display within 5s.");
    process.env.CGP_DESKTOP_WM = "1";
    console.log("CGP desktop window manager: openbox");
  }
}
process.on("exit", () => windowManager?.kill());

const electronArgs = [join(root, "dist/desktop/main.cjs")];
if (process.platform === "linux") electronArgs.unshift("--ozone-platform=x11", "--disable-gpu");
const rootUser = typeof process.getuid === "function" && process.getuid() === 0;
if (rootUser) electronArgs.unshift("--no-sandbox", "--disable-setuid-sandbox");

const app = await electron.launch({
  executablePath,
  cwd: root,
  args: electronArgs,
  timeout: 60000,
  env: {
    ...process.env,
    CGP_DESKTOP_E2E: "1",
    CGP_DESKTOP_USER_DATA: userData,
    CGP_DESKTOP_DISABLE_GPU: process.platform === "linux" ? "1" : "",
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
  const sized = await app.evaluate(async ({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) throw new Error("No desktop window.");
    const work = screen.getDisplayMatching(win.getBounds()).workArea;
    win.setPosition(work.x, work.y);
    const content = win.getContentSize();
    const bounds = win.getBounds();
    const frameWidth = Math.max(0, bounds.width - content[0]);
    const frameHeight = Math.max(0, bounds.height - content[1]);
    const fitted = screen.getDisplayMatching(win.getBounds()).workArea;
    const targetW = Math.max(1, Math.min(1100, Math.floor(fitted.width - frameWidth)));
    const targetH = Math.max(1, Math.min(720, Math.floor(fitted.height - frameHeight)));
    const round = (size: number[]) => [Math.round(size[0] ?? 0), Math.round(size[1] ?? 0)];
    const applied = await new Promise<number[]>((resolveSize) => {
      const timer = setTimeout(() => resolveSize(round(win.getContentSize())), 1500);
      const check = () => {
        const size = round(win.getContentSize());
        if (size[0] === targetW && size[1] === targetH) {
          clearTimeout(timer);
          win.removeListener("resize", check);
          resolveSize(size);
        }
      };
      win.on("resize", check);
      win.setContentSize(targetW, targetH);
      check();
    });
    return { applied, targetW, targetH, work: fitted, frameWidth, frameHeight };
  });
  console.log("CGP desktop content fit: " + JSON.stringify(sized));
  assert.deepEqual(sized.applied, [sized.targetW, sized.targetH], JSON.stringify(sized));
  if (Math.floor(sized.work.width - sized.frameWidth) >= 1100 && Math.floor(sized.work.height - sized.frameHeight) >= 720) {
    assert.deepEqual(sized.applied, [1100, 720], "The display can fit 1100x720. " + JSON.stringify(sized));
  }
  const expectWindowManager = process.platform !== "linux" || process.env.CGP_DESKTOP_WM === "1";
  if (expectWindowManager) {
    const frame = await app.evaluate(async ({ BrowserWindow, screen }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error("No desktop window.");
      const wait = (event: "minimize" | "restore" | "maximize" | "unmaximize") => new Promise<void>((resolveEvent, rejectEvent) => {
        const timer = setTimeout(() => {
          const size = win.getContentSize();
          rejectEvent(new Error(event + " event did not arrive"
            + " minimized=" + String(win.isMinimized())
            + " maximized=" + String(win.isMaximized())
            + " size=" + size.join("x")
            + " bounds=" + JSON.stringify(win.getBounds())));
        }, 5000);
        const done = () => {
          clearTimeout(timer);
          resolveEvent();
        };
        if (event === "minimize") win.once("minimize", done);
        else if (event === "restore") win.once("restore", done);
        else if (event === "maximize") win.once("maximize", done);
        else win.once("unmaximize", done);
      });
      const work = screen.getDisplayMatching(win.getBounds()).workArea;
      const content = win.getContentSize();
      const bounds = win.getBounds();
      const frameWidth = Math.max(0, bounds.width - content[0]);
      const frameHeight = Math.max(0, bounds.height - content[1]);
      const smallW = Math.min(960, Math.max(320, Math.floor(work.width - frameWidth - 48)));
      const smallH = Math.min(640, Math.max(240, Math.floor(work.height - frameHeight - 48)));
      win.unmaximize();
      await new Promise<void>((resolveSmall) => {
        const timer = setTimeout(resolveSmall, 800);
        const check = () => {
          const size = win.getContentSize();
          if (Math.round(size[0]) === smallW && Math.round(size[1]) === smallH) {
            clearTimeout(timer);
            win.removeListener("resize", check);
            resolveSmall();
          }
        };
        win.on("resize", check);
        win.setContentSize(smallW, smallH);
        check();
      });
      const minimizedEvent = wait("minimize");
      win.minimize();
      await minimizedEvent;
      const minimized = win.isMinimized();
      const restoredEvent = wait("restore");
      win.restore();
      await restoredEvent;
      const maximizedEvent = wait("maximize");
      win.maximize();
      await maximizedEvent;
      const maximized = win.isMaximized();
      const unmaximizeEvent = wait("unmaximize");
      win.unmaximize();
      await unmaximizeEvent;
      return { minimized, maximized, restored: !win.isMinimized() && !win.isMaximized() };
    });
    assert.equal(frame.minimized, true, "minimize event arrived but isMinimized was false");
    assert.equal(frame.maximized, true, "maximize event arrived but isMaximized was false");
    assert.equal(frame.restored, true);
  } else {
    const frame = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error("No desktop window.");
      win.minimize();
      const minimized = win.isMinimized();
      if (minimized) win.restore();
      win.maximize();
      const maximized = win.isMaximized();
      if (maximized) win.unmaximize();
      return { minimized, maximized, restored: !win.isMinimized() && !win.isMaximized() };
    });
    console.log("desktop frame without a window manager: " + JSON.stringify(frame));
  }
  const status = await page.evaluate(async () => {
    const response = await fetch("/api/status");
    return await response.json() as { profilePath?: string | null };
  });
  assert.equal(status.profilePath, alpha.profilePath);
  const shot = join(evidence, "studio-" + process.platform + ".png");
  await page.screenshot({ path: shot });
  console.log("CGP desktop screenshot: " + shot);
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
  console.log("CGP desktop window check passed. Screenshot: " + shot);
  windowManager?.kill();
} catch (error) {
  console.error(error);
  windowManager?.kill();
  await finish(app).catch(() => undefined);
  process.exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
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
