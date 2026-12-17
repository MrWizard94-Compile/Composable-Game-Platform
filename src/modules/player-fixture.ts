/**
 * Browser-safe yard package used by the player tests.
 * It is not in the bundled registry and it does not import Node.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyScene } from "./scene.ts";

export const YARD_ID = "org.example.yard";

export const YARD_SOURCE = `
const stage = { tick: 0, x: 0, failed: false, clicks: 0 };
export const implementation = {
  register(ctx) {
    globalThis.__cgpYardRegisters = (globalThis.__cgpYardRegisters ?? 0) + 1;
    ctx.keep(stage);
    ctx.contribute("runtime.seed", { id: "seed", payload() {
      stage.tick = 0; stage.x = 0; stage.failed = false; stage.clicks = 0; return {};
    } });
    ctx.contribute("runtime.bindings", { id: "bindings", payload() {
      return {
        actions: [
          { id: "step", label: "Step" },
          { id: "east", label: "East" },
          { id: "click", label: "Click" },
          { id: "fail", label: "Fail" },
        ],
        keys: { d: "east", " ": "step" },
        devices: ["keyboard", "mouse", "gamepad"],
      };
    } });
    ctx.contribute("runtime.act", { id: "act", payload(input) {
      const action = input && typeof input === "object" && "action" in input ? input.action : "";
      if (action === "step") stage.tick += 1;
      else if (action === "east") { stage.x += 16; stage.tick += 1; }
      else if (action === "click") { stage.clicks += 1; stage.tick += 1; }
      else if (action === "fail") { stage.failed = true; stage.tick += 1; }
      else throw new Error("unknown");
      return {};
    } });
    ctx.contribute("runtime.status", { id: "status", payload() {
      const outcome = stage.failed ? "failure" : stage.x >= 32 ? "success" : "continue";
      const label = outcome === "failure" ? " Fail" : outcome === "success" ? " Win" : "";
      return {
        phase: "Yard",
        detail: "Tick " + stage.tick + " x " + stage.x + " clicks " + stage.clicks + label,
        outcome,
        cue: outcome === "continue" ? "step" : "hit",
        terminal: outcome !== "continue",
      };
    } });
    ctx.contribute("runtime.frame", { id: "frame", payload() {
      return {
        width: 640,
        height: 360,
        camera: { x: 0, y: 0, zoom: 1 },
        ops: [
          { kind: "fill", color: "#101b2b", layer: 0 },
          { kind: "rect", x: 40 + stage.x, y: 140, w: 48, h: 48, fill: stage.failed ? "#a45a3a" : "#3f5c48", layer: 1 },
        ],
      };
    } });
    ctx.contribute("runtime.tone", { id: "tone", payload(input) {
      const cue = input && typeof input === "object" && "cue" in input ? input.cue : "step";
      if (cue === "hit") return { cue: cue, hz: 520, ms: 90 };
      return { cue: "step", hz: 180, ms: 30 };
    } });
    ctx.contribute("runtime.clock", { id: "clock", payload() { return { mode: "fixed", hz: 4 }; } });
  },
  exportState() {
    return { tick: stage.tick, x: stage.x, failed: stage.failed, clicks: stage.clicks };
  },
  importState(_ctx, saved) {
    if (!saved || typeof saved !== "object" || typeof saved.tick !== "number" || typeof saved.x !== "number") {
      throw new Error("Yard save is invalid.");
    }
    stage.tick = saved.tick;
    stage.x = saved.x;
    stage.failed = saved.failed === true;
    stage.clicks = typeof saved.clicks === "number" ? saved.clicks : 0;
  },
};
`;

export const YARD_MANIFEST = {
  moduleId: YARD_ID,
  name: "Yard",
  description: "Separately authored scene provider. Not part of the CMSP catalog.",
  version: "1.0.0",
  moduleApi: ">=1.0.0 <2.0.0",
  requires: [{ capability: "runtime.shell", version: "^1.0.0" }],
  provides: [{ capability: "cgp.scene", version: "1.0.0" }],
  save: { version: "1.0.0" },
  connectsTo: [
    { slot: "runtime.seed", contract: "runtime.seed/1" },
    { slot: "runtime.bindings", contract: "runtime.bindings/1" },
    { slot: "runtime.act", contract: "runtime.act/1" },
    { slot: "runtime.frame", contract: "runtime.frame/1" },
    { slot: "runtime.status", contract: "runtime.status/1" },
    { slot: "runtime.tone", contract: "runtime.tone/1" },
    { slot: "runtime.clock", contract: "runtime.clock/1" },
  ],
  exposesSlots: [],
  permissions: [],
  author: "Example",
  license: "MIT",
};

export type ShellBytes = { module: Uint8Array; manifest: Uint8Array };

/** Writes a sealed export. A missing shell uses the explicit platform role and does not copy shell bytes. */
export function writeYardExport(root: string, shell?: ShellBytes): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, YARD_ID + ".mjs"), YARD_SOURCE);
  writeFileSync(join(root, YARD_ID + ".manifest.json"), JSON.stringify(YARD_MANIFEST, null, 2) + "\n");
  const modules: { moduleId: string; version: string; file?: string; manifest?: string; role?: "platform" }[] = [];
  if (shell) {
    writeFileSync(join(root, "org.cgp.runtime-shell.mjs"), shell.module);
    writeFileSync(join(root, "org.cgp.runtime-shell.manifest.json"), shell.manifest);
    modules.push({
      moduleId: "org.cgp.runtime-shell",
      version: "1.0.0",
      file: "org.cgp.runtime-shell.mjs",
      manifest: "org.cgp.runtime-shell.manifest.json",
    });
  } else {
    modules.push({ moduleId: "org.cgp.runtime-shell", version: "1.0.0", role: "platform" });
  }
  modules.push({
    moduleId: YARD_ID,
    version: "1.0.0",
    file: YARD_ID + ".mjs",
    manifest: YARD_ID + ".manifest.json",
  });
  writeFileSync(join(root, "scene.json"), JSON.stringify(emptyScene("Yard")) + "\n");
  writeFileSync(join(root, "cgp-export.json"), JSON.stringify({
    format: "cgp.export/1",
    name: "Yard",
    execution: "trusted-in-process",
    modules,
    actions: ["step", "east", "click", "fail"],
  }, null, 2) + "\n");
  sealExport(root);
}

/** Hashes the regular files already in the export. It does not import them. */
export function sealExport(root: string): void {
  const files: Record<string, string> = {};
  const add = (rel: string): void => {
    const full = join(root, rel);
    const info = lstatSync(full);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("Export seal expected a regular file: " + rel);
    files[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
  };
  const walk = (rel: string, depth: number): void => {
    if (depth > 8) throw new Error("Export seal tree is too deep.");
    const info = lstatSync(join(root, rel));
    if (info.isSymbolicLink()) throw new Error("Export seal expected a regular file: " + rel);
    if (info.isDirectory()) {
      for (const name of readdirSync(join(root, rel))) walk(rel ? rel + "/" + name : name, depth + 1);
      return;
    }
    if (rel === "export-integrity.json") return;
    add(rel);
  };
  for (const name of readdirSync(root)) {
    if (name === "export-integrity.json") continue;
    walk(name, 0);
  }
  writeFileSync(join(root, "export-integrity.json"), JSON.stringify({
    format: "cgp.export-integrity/1",
    files,
  }, null, 2) + "\n");
}
