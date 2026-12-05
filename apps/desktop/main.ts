/**
 * CGP desktop shell. Electron opens one native window onto the studio.
 * Closing the window shuts the composition down before any package lease is released.
 * A successful launch of this process is not a Windows installation acceptance.
 */

import { app, BrowserWindow, Menu, dialog, type MenuItemConstructorOptions } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", CGP_DESKTOP_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  const port = new Promise<number>((resolvePort, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("Studio server did not open a port.")), 20000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      text += chunk;
      const match = text.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolvePort(Number(match[1]));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("Studio server exited before it was ready (" + String(code) + ")."));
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
  const root = [located, join(located, ".."), join(located, "../.."), process.cwd()].find((candidate) => existsSync(join(candidate, "scripts/serve-console.ts")));
  if (!root) throw new Error("CGP desktop could not find scripts/serve-console.ts from " + located + ".");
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
      const before = window.getContentSize();
      window.minimize();
      const minimized = window.isMinimized();
      if (minimized) window.restore();
      window.maximize();
      const maximized = window.isMaximized();
      if (maximized) window.unmaximize();
      window.setContentSize(1100, 720);
      const resized = window.getContentSize();
      writeFileSync(join(userData(), "smoke.json"), JSON.stringify({
        ok: true,
        title: window.getTitle(),
        minimized,
        maximized,
        restored: !window.isMinimized(),
        width: resized[0],
        height: resized[1],
        startedWidth: before[0],
        startedHeight: before[1],
      }) + "\n");
      window.close();
    } catch (error) {
      writeFileSync(join(userData(), "smoke.json"), JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }) + "\n");
      app.exit(1);
    }
  }
}).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  app.exit(1);
});

function safeOpen(directory: string): ProjectPaths | undefined {
  try {
    return openProjectDirectory(directory);
  } catch {
    return undefined;
  }
}
