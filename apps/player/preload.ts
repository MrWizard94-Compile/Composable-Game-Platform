import { contextBridge, ipcRenderer } from "electron";

const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld("cgpPlayer", {
  inspect: () => invoke("cgp-player-inspect"),
  authorize: () => invoke("cgp-player-authorize"),
  act: (action: string) => invoke("cgp-player-act", action),
  frame: () => invoke("cgp-player-frame"),
  status: () => invoke("cgp-player-status"),
  tone: (cue: string) => invoke("cgp-player-tone", cue),
  bindings: () => invoke("cgp-player-bindings"),
  clock: () => invoke("cgp-player-clock"),
  restart: () => invoke("cgp-player-restart"),
  save: () => invoke("cgp-player-save"),
  restore: () => invoke("cgp-player-restore"),
  shutdown: () => invoke("cgp-player-shutdown"),
});
