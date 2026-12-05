/**
 * CGP desktop shell. Electron opens one native window onto the studio.
 * Closing the window shuts the composition down before any package lease is released.
 * A successful launch of this process is not a Windows installation acceptance.
 */

import { app, BrowserWindow, Menu, dialog, screen, type MenuItemConstructorOptions } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { defaultSettings, runShutdown, settingsError, type DesktopSettings } from "./lifecycle.ts";
import {
  openProjectDirectory,
  rememberProject,
  writeBlankProject,
  type ProjectPaths,
} from "./projects.ts";

if (process.env.CGP_DESKTOP_NO_SANDBOX === "1") app.commandLine.appendSwitch("no-sandbox");
if (process.env.CGP_DESKTOP_DISABLE_GPU === "1") app.commandLine.appendSwitch("disable-gpu");

const smoke = process.env.CGP_DESKTOP_SMOKE === "1";
const e2e = process.env.CGP_DESKTOP_E2E === "1";

function desktopLog(message: string): void {
  const dir = process.env.CGP_DESKTOP_USER_DATA;
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "startup.log"), message.replace(/\r?\n/g, "\n") + "\n");
  } catch {
    /* a missing log must not hide the original failure */
  }
}

function writeSmoke(value: unknown): void {
  const dir = process.env.CGP_DESKTOP_USER_DATA;
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "smoke.json"), JSON.stringify(value) + "\n");
  } catch (error) {
    desktopLog("smoke.json was not written: " + (error instanceof Error ? error.message : String(error)));
  }
}

desktopLog("execPath " + process.execPath);
desktopLog("smoke " + String(smoke) + " sandboxSwitch " + String(process.env.CGP_DESKTOP_NO_SANDBOX === "1"));

if (process.env.CGP_DESKTOP_USER_DATA) app.setPath("userData", process.env.CGP_DESKTOP_USER_DATA);
app.setName("CGP");

if (!e2e && !smoke && !app.requestSingleInstanceLock()) app.quit();

const userData = () => app.getPath("userData");
const settingsPath = () => join(userData(), "settings.json");
const storeDirectory = () => join(userData(), "content-store");
const stagingDirectory = () => join(userData(), "staging");

type Studio = {
  child: ChildProcess;
  port: number;
  token: string;
  sessionCount(): Promise<number>;
  rebind(paths: ProjectPaths): Promise<void>;
  close(): Promise<void>;
};

function loadSettings(): DesktopSettings {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath(), "utf8")) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !("recents" in parsed)) parsed.recents = [];
    if (settingsError(parsed)) return defaultSettings();
    return parsed as DesktopSettings;
  } catch {
    return defaultSettings();
  }
}

function requestJson(port: number, method: string, pathname: string, body?: unknown, token?: string): Promise<Record<string, unknown>> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolveJson, reject) => {
    const req = httpRequest({
      hostname: "127.0.0.1",
      port,
      path: pathname,
      method,
      headers: {
        ...(payload ? { "content-type": "application/json", "content-length": String(payload.byteLength) } : {}),
        ...(token ? { "x-cgp-desktop-token": token } : {}),
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          reject(new Error(text || "Studio response was not JSON."));
          return;
        }
        if ((response.statusCode ?? 500) >= 400) reject(new Error(typeof parsed.error === "string" ? parsed.error : "Studio request failed."));
        else resolveJson(parsed);
      });
    });
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

function startStudio(root: string, paths?: ProjectPaths): Promise<Studio> {
  const token = randomBytes(32).toString("hex");
  const args = [
    "--experimental-strip-types",
    join(root, "scripts/serve-console.ts"),
    "--port", "0",
    "--store", storeDirectory(),
    "--staging", stagingDirectory(),
  ];
  if (paths) args.push("--profile", paths.profilePath, "--lock", paths.lockPath);
  desktopLog("studio cwd " + root);
  desktopLog("studio script " + args[1]);
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", CGP_DESKTOP_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverError = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    serverError = (serverError + text).slice(-4000);
    desktopLog(text.trimEnd());
    process.stderr.write(chunk);
  });
  const port = new Promise<number>((resolvePort, reject) => {
    let text = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Studio server did not open a port. " + serverError));
    }, 20000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      text += chunk;
      desktopLog(chunk.trimEnd());
      const match = text.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (!match || settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePort(Number(match[1]));
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("Studio server exited before it was ready (" + String(code) + "). " + serverError));
    });
  });
  return port.then((opened) => ({
    child,
    port: opened,
    token,
    async sessionCount() {
      const status = await requestJson(opened, "GET", "/api/status");
      return typeof status.openSessions === "number" ? status.openSessions : 0;
    },
    async rebind(next) {
      await requestJson(opened, "POST", "/api/desktop/bind", {
        profilePath: next.profilePath,
        lockPath: next.lockPath,
        storeDirectory: storeDirectory(),
        stagingDirectory: stagingDirectory(),
      }, token);
    },
    close() {
      return new Promise((resolveClose) => {
        if (child.exitCode !== null) {
          resolveClose();
          return;
        }
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolveClose();
        }, 5000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveClose();
        });
        child.kill("SIGTERM");
      });
    },
  }));
}

void app.whenReady().then(async () => {
  const located = app.getAppPath();
  desktopLog("appPath " + located);
  const root = [located, join(located, ".."), join(located, "../.."), process.cwd()].find((candidate) => existsSync(join(candidate, "scripts/serve-console.ts")));
  if (!root) throw new Error("CGP desktop could not find scripts/serve-console.ts from " + located + ".");
  desktopLog("studioRoot " + root);
  const iconPath = join(root, "assets/brand/icon.png");
  mkdirSync(storeDirectory(), { recursive: true });
  mkdirSync(stagingDirectory(), { recursive: true });
  const settings = loadSettings();
  let recents = settings.recents.slice();
  let currentProject = settings.lastProject;
  const initial = currentProject ? safeOpen(currentProject) : undefined;
  const server = await startStudio(root, initial);
  const origin = "http://127.0.0.1:" + server.port;
  let allowClose = false;
  let closeFlight: Promise<void> | undefined;

  const window = new BrowserWindow({
    width: settings.width,
    height: settings.height,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: "CGP · Composable Game Platform",
    backgroundColor: "#0B1220",
    icon: iconPath,
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  if (settings.maximized) window.maximize();
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== origin && !url.startsWith(origin + "/")) event.preventDefault();
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });

  const persist = () => {
    const bounds = window.getBounds();
    const next: DesktopSettings = {
      width: Math.min(3840, Math.max(960, Math.round(bounds.width))),
      height: Math.min(2160, Math.max(640, Math.round(bounds.height))),
      maximized: window.isMaximized(),
      lastProject: currentProject,
      recents,
    };
    if (!settingsError(next)) writeFileSync(settingsPath(), JSON.stringify(next, null, 2) + "\n");
  };
  window.on("resize", persist);
  window.on("move", persist);
  window.on("maximize", persist);
  window.on("unmaximize", persist);

  async function pageCall(script: string): Promise<unknown> {
    if (window.isDestroyed() || window.webContents.isDestroyed()) {
      if (await server.sessionCount() > 0) throw new Error("The window is gone while a stored session is still open.");
      return undefined;
    }
    return window.webContents.executeJavaScript(script);
  }

  async function shutdownComposition(): Promise<void> {
    const ready = await pageCall("typeof window.__cgpDesktopShutdownComposition === \"function\"");
    if (ready !== true) {
      if (await server.sessionCount() > 0) throw new Error("Studio shutdown is not ready while a stored session is open.");
      return;
    }
    await pageCall("window.__cgpDesktopQuitting = true; window.__cgpDesktopShutdownComposition()");
  }

  async function releaseSession(): Promise<void> {
    const ready = await pageCall("typeof window.__cgpDesktopReleaseSession === \"function\"");
    if (ready !== true) {
      if (await server.sessionCount() > 0) throw new Error("Studio release is not ready while a stored session is open.");
      return;
    }
    await pageCall("window.__cgpDesktopQuitting = true; window.__cgpDesktopReleaseSession()");
  }

  async function closeServer(): Promise<void> {
    await server.close();
  }

  async function orderedQuit(): Promise<void> {
    try {
      await runShutdown({ composition: true, session: true, server: true }, {
        shutdownComposition,
        releaseSession,
        closeServer,
        quit: () => {
          allowClose = true;
          persist();
          if (smoke) app.exit(0);
          else app.quit();
        },
      });
    } catch (error) {
      allowClose = false;
      const message = error instanceof Error ? error.message : String(error);
      await pageCall("window.__cgpDesktopQuitting = false").catch(() => undefined);
      if (smoke) {
        writeFileSync(join(userData(), "smoke.json"), JSON.stringify({ ok: false, error: message }) + "\n");
        app.exit(1);
        return;
      }
      if (e2e) {
        console.error(message);
        return;
      }
      await dialog.showMessageBox(window, {
        type: "error",
        title: "CGP did not quit",
        message: "The composition is still open, so the package lease was kept.",
        detail: message,
      });
    }
  }

  async function bindProject(paths: ProjectPaths): Promise<void> {
    await shutdownComposition();
    if (await server.sessionCount() > 0) await releaseSession();
    await server.rebind(paths);
    currentProject = paths.directory;
    recents = rememberProject(recents, paths.directory);
    persist();
    rebuildMenu();
    if (!window.webContents.isDestroyed()) window.webContents.reload();
  }

  async function chooseDirectory(title: string): Promise<string | undefined> {
    const result = await dialog.showOpenDialog(window, {
      title,
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? undefined : result.filePaths[0];
  }

  async function newProject(): Promise<void> {
    const directory = await chooseDirectory("Choose a folder for the new CGP project");
    if (!directory) return;
    try {
      const existing = safeOpen(directory);
      if (existing) {
        const choice = await dialog.showMessageBox(window, {
          type: "question",
          buttons: ["Open it", "Cancel"],
          defaultId: 0,
          cancelId: 1,
          message: "That folder already has a CGP project.",
          detail: existing.profilePath,
        });
        if (choice.response !== 0) return;
        await bindProject(existing);
        return;
      }
      await bindProject(writeBlankProject(directory));
    } catch (error) {
      await dialog.showMessageBox(window, {
        type: "error",
        message: "CGP could not create that project.",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function openProject(): Promise<void> {
    const directory = await chooseDirectory("Open a CGP project folder");
    if (!directory) return;
    try {
      await bindProject(openProjectDirectory(directory));
    } catch (error) {
      await dialog.showMessageBox(window, {
        type: "error",
        message: "CGP could not open that folder.",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function rebuildMenu(): void {
    const recentItems: MenuItemConstructorOptions[] = recents.length === 0
      ? [{ label: "No recent projects", enabled: false }]
      : recents.map((directory) => ({
          label: directory,
          click: () => {
            void bindProject(openProjectDirectory(directory)).catch((error: unknown) => {
              dialog.showMessageBox(window, {
                type: "error",
                message: "CGP could not reopen that project.",
                detail: error instanceof Error ? error.message : String(error),
              });
            });
          },
        }));
    const template: MenuItemConstructorOptions[] = [
      {
        label: "File",
        submenu: [
          { label: "New Project…", accelerator: "CmdOrCtrl+N", click: () => void newProject() },
          { label: "Open Project…", accelerator: "CmdOrCtrl+O", click: () => void openProject() },
          { label: "Open Recent", submenu: recentItems },
          { type: "separator" },
          { label: "Quit", accelerator: "CmdOrCtrl+Q", click: () => window.close() },
        ],
      },
      {
        label: "View",
        submenu: [
          {
            label: "Reload Studio",
            accelerator: "CmdOrCtrl+R",
            click: () => {
              void (async () => {
                await shutdownComposition();
                if (await server.sessionCount() > 0) await releaseSession();
                window.webContents.reload();
              })().catch((error: unknown) => {
                dialog.showMessageBox(window, {
                  type: "error",
                  message: "CGP did not reload. The package lease was kept.",
                  detail: error instanceof Error ? error.message : String(error),
                });
              });
            },
          },
          { label: "Minimize", accelerator: "CmdOrCtrl+M", click: () => window.minimize() },
          { label: "Maximize", accelerator: "F11", click: () => window.isMaximized() ? window.unmaximize() : window.maximize() },
          { label: "Restore", click: () => { window.restore(); window.unmaximize(); } },
          {
            label: "Reset Window Size",
            click: () => {
              window.unmaximize();
              window.setSize(1280, 800);
            },
          },
        ],
      },
      {
        label: "Help",
        submenu: [
          {
            label: "Keyboard Shortcuts",
            click: () => {
              void dialog.showMessageBox(window, {
                type: "info",
                title: "CGP shortcuts",
                message: "File and window shortcuts",
                detail: [
                  "Ctrl+N or Cmd+N — new project folder",
                  "Ctrl+O or Cmd+O — open a project folder",
                  "Ctrl+R or Cmd+R — reload the studio after composition shutdown",
                  "Ctrl+M or Cmd+M — minimize",
                  "F11 — maximize or restore",
                  "Ctrl+Q or Cmd+Q — quit after composition shutdown",
                ].join("\n"),
              });
            },
          },
          {
            label: "About CGP",
            click: () => {
              void dialog.showMessageBox(window, {
                type: "info",
                title: "About CGP",
                message: "Composable Game Platform",
                detail: [
                  "Wizard Productions AI Studio",
                  "Human-directed · AI-assisted",
                  "",
                  "This window hosts the studio. The page has no Node integration.",
                  "A stored package still runs only after trusted-development authorization.",
                  "That authorization is not a sandbox.",
                  "Closing the window shuts the composition down before releasing a package lease.",
                ].join("\n"),
                icon: iconPath,
              });
            },
          },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  rebuildMenu();
  window.on("close", (event) => {
    if (allowClose) return;
    event.preventDefault();
    if (closeFlight) return;
    closeFlight = orderedQuit().finally(() => {
      closeFlight = undefined;
    });
  });
  window.once("ready-to-show", () => window.show());
  await window.loadURL(origin + "/");

  if (e2e) {
    Object.assign(globalThis, {
      __cgpTest: {
        openProject: (directory: string) => bindProject(openProjectDirectory(directory)),
        createProject: (directory: string) => bindProject(writeBlankProject(directory)),
        project: () => currentProject,
      },
    });
  }

  if (smoke) {
    try {
      const started = Date.now();
      let ready = false;
      while (Date.now() - started < 20000) {
        ready = (await pageCall("typeof window.__cgpDesktopShutdownComposition === \"function\"")) === true;
        if (ready) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      if (!ready) throw new Error("Studio did not publish a shutdown hook.");
      const frame = await new Promise<{ minimized: boolean; maximized: boolean; restored: boolean; width: number; height: number; targetWidth: number; targetHeight: number }>((resolveFrame, rejectFrame) => {
        const work = screen.getDisplayMatching(window.getBounds()).workArea;
        window.setPosition(work.x, work.y);
        const content = window.getContentSize();
        const bounds = window.getBounds();
        const frameWidth = Math.max(0, bounds.width - content[0]);
        const frameHeight = Math.max(0, bounds.height - content[1]);
        const fitted = screen.getDisplayMatching(window.getBounds()).workArea;
        const targetWidth = Math.max(1, Math.min(1100, Math.floor(fitted.width - frameWidth)));
        const targetHeight = Math.max(1, Math.min(720, Math.floor(fitted.height - frameHeight)));
        const round = (size: number[]) => [Math.round(size[0] ?? 0), Math.round(size[1] ?? 0)];
        const fail = (message: string): never => {
          throw new Error(message + " work=" + fitted.width + "x" + fitted.height + " frame=" + frameWidth + "x" + frameHeight);
        };
        const wait = (event: "minimize" | "restore" | "maximize" | "unmaximize") => new Promise<void>((resolveEvent, rejectEvent) => {
          const timer = setTimeout(() => {
            const size = window.getContentSize();
            rejectEvent(new Error(event + " event did not arrive"
              + " minimized=" + String(window.isMinimized())
              + " maximized=" + String(window.isMaximized())
              + " size=" + size.join("x")
              + " bounds=" + JSON.stringify(window.getBounds())));
          }, 5000);
          const done = () => {
            clearTimeout(timer);
            resolveEvent();
          };
          if (event === "minimize") window.once("minimize", done);
          else if (event === "restore") window.once("restore", done);
          else if (event === "maximize") window.once("maximize", done);
          else window.once("unmaximize", done);
        });
        void (async () => {
          window.setPosition(work.x, work.y);
          const smallW = Math.min(960, Math.max(320, Math.floor(fitted.width - frameWidth - 48)));
          const smallH = Math.min(640, Math.max(240, Math.floor(fitted.height - frameHeight - 48)));
          window.unmaximize();
          await new Promise<void>((resolveSmall) => {
            const timer = setTimeout(resolveSmall, 800);
            const check = () => {
              const size = round(window.getContentSize());
              if (size[0] === smallW && size[1] === smallH) {
                clearTimeout(timer);
                window.removeListener("resize", check);
                resolveSmall();
              }
            };
            window.on("resize", check);
            window.setContentSize(smallW, smallH);
            check();
          });
          const minimizeEvent = wait("minimize");
          window.minimize();
          await minimizeEvent;
          const minimized = window.isMinimized();
          if (!minimized) fail("minimize event fired but the window did not stay minimized");
          const restoreEvent = wait("restore");
          window.restore();
          await restoreEvent;
          const maximizeEvent = wait("maximize");
          window.maximize();
          await maximizeEvent;
          const maximized = window.isMaximized();
          if (!maximized) fail("maximize event fired but the window did not stay maximized");
          const unmaximizeEvent = wait("unmaximize");
          window.unmaximize();
          await unmaximizeEvent;
          const resized = await new Promise<number[]>((resolveSize) => {
            const timer = setTimeout(() => resolveSize(round(window.getContentSize())), 1500);
            const check = () => {
              const size = round(window.getContentSize());
              if (size[0] === targetWidth && size[1] === targetHeight) {
                clearTimeout(timer);
                window.removeListener("resize", check);
                resolveSize(size);
              }
            };
            window.on("resize", check);
            window.setContentSize(targetWidth, targetHeight);
            check();
          });
          if (resized[0] !== targetWidth || resized[1] !== targetHeight) {
            fail("content size " + resized.join("x") + " != " + targetWidth + "x" + targetHeight);
          }
          resolveFrame({
            minimized,
            maximized,
            restored: !window.isMinimized() && !window.isMaximized(),
            width: resized[0] ?? 0,
            height: resized[1] ?? 0,
            targetWidth,
            targetHeight,
          });
        })().catch(rejectFrame);
      });
      if (!frame.restored) throw new Error("The window was not restored after minimize and maximize.");
      writeSmoke({ ok: true, title: window.getTitle(), ...frame });
      desktopLog("smoke ok");
      window.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      desktopLog(message);
      writeSmoke({ ok: false, error: message });
      app.exit(1);
    }
  }
}).catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  desktopLog(message);
  writeSmoke({ ok: false, error: message });
  console.error(message);
  app.exit(1);
});

function safeOpen(directory: string): ProjectPaths | undefined {
  try {
    return openProjectDirectory(directory);
  } catch {
    return undefined;
  }
}
