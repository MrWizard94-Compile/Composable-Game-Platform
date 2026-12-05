import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isModuleId } from "../src/foundations/manifest.ts";
import { sceneError, type SceneDocument } from "../src/modules/scene.ts";

export type ExportModule = { moduleId: string; version: string };

export type ExportFailpoint = "after-stage" | "after-move-aside";

export type ExportWriteOptions = {
  overwrite?: boolean;
  failpoint?: ExportFailpoint;
};

const FORMAT = "cgp.export/1";

export async function writeGameExport(
  outDir: string,
  spec: { name: string; modules: ExportModule[]; scene: SceneDocument },
  options: ExportWriteOptions = {},
): Promise<void> {
  const problem = sceneError(spec.scene);
  if (problem) throw new Error(problem);
  if (typeof spec.name !== "string" || spec.name.length < 1 || spec.name.length > 80) throw new Error("Export name is invalid.");
  if (!Array.isArray(spec.modules) || spec.modules.length < 1 || spec.modules.length > 32) throw new Error("Export module list is invalid.");
  for (const item of spec.modules) {
    if (!item || !isModuleId(item.moduleId) || typeof item.version !== "string" || item.version.length < 1 || item.version.length > 32) {
      throw new Error("Export module pin is invalid.");
    }
  }
  const dest = resolve(outDir);
  if (dest === dirname(dest)) throw new Error("Export destination cannot be a filesystem root.");
  const parent = dirname(dest);
  const name = basename(dest);
  if (!name || name === "." || name === "..") throw new Error("Export destination name is invalid.");
  const parentKind = classify(parent);
  if (parentKind === "missing") throw new Error("Export destination parent does not exist.");
  if (parentKind !== "dir") throw new Error("Export destination parent is not a real directory.");
  recover(parent, name, dest);
  cleanupStale(parent, name);
  const existing = classify(dest);
  if (existing === "symlink" || existing === "other") throw new Error("Export path is not a real directory.");
  if (existing === "dir") {
    if (!isExportDir(dest)) throw new Error("Export destination is not an existing CGP export. Refusing to delete it.");
    if (options.overwrite !== true) throw new Error("Export destination already exists. Pass overwrite to replace that CGP export.");
  }
  const stage = join(parent, "." + name + ".cgp-staging-" + randomBytes(4).toString("hex"));
  const backup = join(parent, "." + name + ".cgp-backup");
  mkdirSync(stage);
  let movedAside = false;
  try {
    await buildInto(stage, spec);
    verifyExport(stage);
    if (options.failpoint === "after-stage") throw new Error("Injected export failure after staging.");
    if (existing === "dir") {
      if (classify(backup) !== "missing") throw new Error("An export backup is already present.");
      renameSync(dest, backup);
      movedAside = true;
      if (options.failpoint === "after-move-aside") throw new Error("Injected export failure after moving the previous export aside.");
    }
    renameSync(stage, dest);
    movedAside = false;
    if (classify(backup) === "dir") rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    if (classify(stage) !== "missing") rmSync(stage, { recursive: true, force: true });
    if (movedAside && classify(dest) === "missing" && classify(backup) === "dir") renameSync(backup, dest);
    throw error;
  }
}

async function buildInto(directory: string, spec: { name: string; modules: ExportModule[]; scene: SceneDocument }): Promise<void> {
  const identity = {
    format: FORMAT,
    name: spec.name,
    version: "1.0.0",
    modules: spec.modules,
    entry: "player.mjs",
    runtime: "node22",
    note: "Run with Node 22: node player.mjs. This folder does not open the authoring workspace. It is not a Windows installer.",
  };
  writeFileSync(join(directory, "cgp-export.json"), JSON.stringify(identity, null, 2) + "\n");
  writeFileSync(join(directory, "scene.json"), JSON.stringify(spec.scene, null, 2) + "\n");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { build } = await import("esbuild");
  await build({
    absWorkingDir: root,
    entryPoints: ["src/modules/export-player-main.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile: join(directory, "player.mjs"),
    logLevel: "silent",
  });
  const integrity = {
    format: "cgp.export-integrity/1",
    files: {
      "cgp-export.json": sha(readFileSync(join(directory, "cgp-export.json"))),
      "scene.json": sha(readFileSync(join(directory, "scene.json"))),
      "player.mjs": sha(readFileSync(join(directory, "player.mjs"))),
    },
  };
  writeFileSync(join(directory, "export-integrity.json"), JSON.stringify(integrity, null, 2) + "\n");
}

function verifyExport(directory: string): void {
  const integrity = JSON.parse(readFileSync(join(directory, "export-integrity.json"), "utf8")) as {
    format?: string;
    files?: Record<string, string>;
  };
  if (integrity.format !== "cgp.export-integrity/1" || !integrity.files) throw new Error("Export integrity record is invalid.");
  for (const name of ["cgp-export.json", "scene.json", "player.mjs"]) {
    const bytes = readFileSync(join(directory, name));
    if (bytes.byteLength < 1) throw new Error("Export file is empty: " + name);
    if (integrity.files[name] !== sha(bytes)) throw new Error("Export file hash does not match: " + name);
  }
  const scene = JSON.parse(readFileSync(join(directory, "scene.json"), "utf8")) as SceneDocument;
  const problem = sceneError(scene);
  if (problem) throw new Error(problem);
  const identity = JSON.parse(readFileSync(join(directory, "cgp-export.json"), "utf8")) as { format?: string; entry?: string };
  if (identity.format !== FORMAT || identity.entry !== "player.mjs") throw new Error("Export identity is invalid.");
}

function recover(parent: string, name: string, dest: string): void {
  const backup = join(parent, "." + name + ".cgp-backup");
  const backupKind = classify(backup);
  if (backupKind === "missing") return;
  if (backupKind !== "dir" || !isExportDir(backup)) throw new Error("Export backup is not a CGP export.");
  const destKind = classify(dest);
  if (destKind === "missing") {
    renameSync(backup, dest);
    return;
  }
  if (destKind === "dir" && isExportDir(dest)) {
    rmSync(backup, { recursive: true, force: true });
    return;
  }
  throw new Error("Export destination is not a CGP export, and a backup is waiting.");
}

function cleanupStale(parent: string, name: string): void {
  const prefix = "." + name + ".cgp-staging-";
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.name.startsWith(prefix) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
    rmSync(join(parent, entry.name), { recursive: true, force: true });
  }
}

function isExportDir(directory: string): boolean {
  if (classify(directory) !== "dir") return false;
  try {
    const parsed = JSON.parse(readFileSync(join(directory, "cgp-export.json"), "utf8")) as { format?: string };
    return parsed.format === FORMAT;
  } catch {
    return false;
  }
}

function classify(path: string): "missing" | "symlink" | "dir" | "other" {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return "symlink";
    if (info.isDirectory()) return "dir";
    return "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
