/**
 * Native window for a verified export. This is not the studio.
 * The renderer is sandboxed. Package code stays in this process until Run.
 */
import { app, BrowserWindow, ipcMain } from "electron";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createPlayerSession, publishPlayerSave, type PlayerSession } from "../../src/modules/player-session.ts";

type Bridge = {
  session?: PlayerSession;
  error?: string;
  saveText?: string;
};

export async function openPlayerWindow(exportDir: string, assetDir: string): Promise<BrowserWindow> {
  const bridge: Bridge = {};
  try {
    bridge.session = createPlayerSession(exportDir);
  } catch (error) {
    bridge.error = error instanceof Error ? error.message : String(error);
  }
  const window = new BrowserWindow({
    width: 960,
    height: 640,
    minWidth: 640,
    minHeight: 480,
    show: false,
    title: "CMSP Player",
    backgroundColor: "#0B1220",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(assetDir, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  window.setMenu(null);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  registerBridge(bridge, exportDir);
  let closing = false;
  window.on("close", (event) => {
    if (closing) return;
    event.preventDefault();
    closing = true;
    void (async () => {
      try {
        await bridge.session?.shutdown();
      } catch (error) {
        console.error(error instanceof Error ? error.message : error);
      }
      window.destroy();
    })();
  });
  window.on("closed", () => {
    if (BrowserWindow.getAllWindows().length === 0) app.quit();
  });
  await window.loadFile(join(assetDir, "index.html"));
  window.show();
  return window;
}

function registerBridge(bridge: Bridge, exportDir: string): void {
  const answer = async (run: () => Promise<unknown>) => {
    try {
      return await run();
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const session = () => {
    if (!bridge.session) throw new Error(bridge.error ?? "Export is not open.");
    return bridge.session;
  };
  ipcMain.removeHandler("cgp-player-inspect");
  ipcMain.removeHandler("cgp-player-authorize");
  ipcMain.removeHandler("cgp-player-act");
  ipcMain.removeHandler("cgp-player-frame");
  ipcMain.removeHandler("cgp-player-status");
  ipcMain.removeHandler("cgp-player-tone");
  ipcMain.removeHandler("cgp-player-bindings");
  ipcMain.removeHandler("cgp-player-clock");
  ipcMain.removeHandler("cgp-player-restart");
  ipcMain.removeHandler("cgp-player-save");
  ipcMain.removeHandler("cgp-player-restore");
  ipcMain.removeHandler("cgp-player-shutdown");
  ipcMain.handle("cgp-player-inspect", () => answer(async () => bridge.session ? bridge.session.summary() : { ok: false, error: bridge.error ?? "Export is not open.", imported: false }));
  ipcMain.handle("cgp-player-authorize", () => answer(() => session().authorize()));
  ipcMain.handle("cgp-player-act", (_event, action: unknown) => answer(() => session().act(typeof action === "string" ? action : "")));
  ipcMain.handle("cgp-player-frame", () => answer(() => session().frame()));
  ipcMain.handle("cgp-player-status", () => answer(() => session().status()));
  ipcMain.handle("cgp-player-tone", (_event, cue: unknown) => answer(() => session().tone(typeof cue === "string" ? cue : "step")));
  ipcMain.handle("cgp-player-bindings", () => answer(() => session().bindings()));
  ipcMain.handle("cgp-player-clock", () => answer(() => session().clock()));
  ipcMain.handle("cgp-player-restart", () => answer(async () => {
    await session().restart();
    return { ok: true };
  }));
  ipcMain.handle("cgp-player-save", () => answer(async () => {
    const saved = await session().save();
    if (saved.ok && saved.document) {
      bridge.saveText = JSON.stringify(saved.document);
      publishPlayerSave(savePath(exportDir), bridge.saveText + "\n");
    }
    return { ok: saved.ok, note: saved.note };
  }));
  ipcMain.handle("cgp-player-restore", () => answer(async () => {
    const text = bridge.saveText ?? readFileSync(savePath(exportDir), "utf8");
    return session().restore(JSON.parse(text) as unknown);
  }));
  ipcMain.handle("cgp-player-shutdown", () => answer(async () => {
    await session().shutdown();
    return { ok: true };
  }));
}

function savePath(exportDir: string): string {
  return join(dirname(exportDir), basename(exportDir) + ".player-save.json");
}
