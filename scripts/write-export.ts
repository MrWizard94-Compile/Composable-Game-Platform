import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isModuleId } from "../src/foundations/manifest.ts";
import { sceneError, type SceneDocument } from "../src/modules/scene.ts";

export type ExportModule = { moduleId: string; version: string };

export async function writeGameExport(outDir: string, spec: { name: string; modules: ExportModule[]; scene: SceneDocument }): Promise<void> {
  const problem = sceneError(spec.scene);
  if (problem) throw new Error(problem);
  if (typeof spec.name !== "string" || spec.name.length < 1 || spec.name.length > 80) throw new Error("Export name is invalid.");
  if (!Array.isArray(spec.modules) || spec.modules.length < 1 || spec.modules.length > 32) throw new Error("Export module list is invalid.");
  for (const item of spec.modules) {
    if (!item || !isModuleId(item.moduleId) || typeof item.version !== "string" || item.version.length < 1 || item.version.length > 32) {
      throw new Error("Export module pin is invalid.");
    }
  }
  const resolved = resolve(outDir);
  rmSync(resolved, { recursive: true, force: true });
  mkdirSync(resolved, { recursive: true });
  const identity = {
    format: "cgp.export/1",
    name: spec.name,
    version: "1.0.0",
    modules: spec.modules,
    entry: "player.mjs",
    runtime: "node22",
    note: "Run with Node 22: node player.mjs. This folder does not open the authoring workspace. It is not a Windows installer.",
  };
  writeFileSync(resolve(resolved, "cgp-export.json"), JSON.stringify(identity, null, 2) + "\n");
  writeFileSync(resolve(resolved, "scene.json"), JSON.stringify(spec.scene, null, 2) + "\n");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { build } = await import("esbuild");
  await build({
    absWorkingDir: root,
    entryPoints: ["src/modules/export-player-main.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile: resolve(resolved, "player.mjs"),
    logLevel: "silent",
  });
}
