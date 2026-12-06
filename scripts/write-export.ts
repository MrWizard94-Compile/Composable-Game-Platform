import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isModuleId } from "../src/foundations/manifest.ts";
import { sceneError, type SceneDocument } from "../src/modules/scene.ts";

export type ExportModule = { moduleId: string; version: string };

export type ExportFailpoint = "after-stage" | "after-move-aside";

export type ExportWriteOptions = {
  /** Replace files named by the previous export's integrity record. Unlisted files stay. */
  replaceOwned?: boolean;
  /** Same as replaceOwned. It does not authorize deleting unlisted user files. */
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
  const replace = options.replaceOwned === true || options.overwrite === true;
  const existing = classify(dest);
  if (existing !== "missing" && existing !== "dir") throw new Error("Export path is not a real directory.");
  if (existing === "dir" && !replace) throw new Error("Export destination already exists. Pass overwrite to replace that CGP export.");
  const token = randomBytes(8).toString("hex");
  const stage = join(parent, "." + name + ".cgp-staging-" + randomBytes(4).toString("hex"));
  const backup = join(parent, "." + name + ".cgp-backup");
  acquireLock(parent, name, stage, token);
  let movedAside = false;
  try {
    mkdirSync(stage);
    await buildInto(stage, spec);
    verifyExport(stage);
    if (options.failpoint === "after-stage") throw new Error("Injected export failure after staging.");
    if (existing === "missing") {
      renameSync(stage, dest);
      return;
    }
    const owned = ownedFiles(dest);
    if (!owned) throw new Error("Export destination has no verified integrity record. Refusing to delete it.");
    const present = entriesOf(dest);
    if (present.some((entry) => entry.kind === "symlink")) throw new Error("Export destination contains a symlink. Refusing to delete it.");
    const foreign = present.filter((entry) => !owned.has(entry.name)).map((entry) => entry.name);
    const staged = entriesOf(stage).map((entry) => entry.name);
    for (const fileName of staged) {
      if (foreign.includes(fileName)) throw new Error("A user file occupies an export path: " + fileName + ". Refusing to delete it.");
    }
    if (classify(backup) !== "missing") throw new Error("An export backup is already present.");
    mkdirSync(backup);
    for (const fileName of owned) {
      const from = join(dest, fileName);
      if (classify(from) === "missing") continue;
      renameSync(from, join(backup, fileName));
    }
    movedAside = true;
    if (options.failpoint === "after-move-aside") throw new Error("Injected export failure after moving the previous export aside.");
    for (const fileName of staged) renameSync(join(stage, fileName), join(dest, fileName));
    rmSync(stage, { recursive: true, force: true });
    rmSync(backup, { recursive: true, force: true });
    movedAside = false;
  } catch (error) {
    restore(dest, stage, backup, movedAside);
    throw error;
  } finally {
    releaseLock(parent, name, token);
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

function ownedFiles(directory: string): Set<string> | undefined {
  if (classify(join(directory, "export-integrity.json")) !== "file") return undefined;
  let integrity: { format?: string; files?: Record<string, string> };
  try {
    integrity = JSON.parse(readFileSync(join(directory, "export-integrity.json"), "utf8")) as { format?: string; files?: Record<string, string> };
  } catch {
    return undefined;
  }
  if (integrity.format !== "cgp.export-integrity/1" || !integrity.files) return undefined;
  const names = Object.keys(integrity.files);
  for (const name of names) {
    if (name === "export-integrity.json" || name.includes("/") || name.includes("\\") || name.includes("\0")) return undefined;
    const path = join(directory, name);
    if (classify(path) !== "file") return undefined;
    if (integrity.files[name] !== sha(readFileSync(path))) return undefined;
  }
  return new Set([...names, "export-integrity.json"]);
}

function recover(parent: string, name: string, dest: string): void {
  const backup = join(parent, "." + name + ".cgp-backup");
  const backupKind = classify(backup);
  if (backupKind === "missing") return;
  if (backupKind !== "dir") throw new Error("Export backup is not a directory.");
  const destKind = classify(dest);
  if (destKind === "missing") {
    if (!isExportDir(backup)) throw new Error("Export backup is not a CGP export.");
    renameSync(backup, dest);
    return;
  }
  if (destKind !== "dir") throw new Error("Export destination is not a real directory, and a backup is waiting.");
  for (const entry of readdirSync(backup)) {
    const target = join(dest, entry);
    if (classify(target) === "missing") renameSync(join(backup, entry), target);
  }
  if (ownedFiles(dest)) rmSync(backup, { recursive: true, force: true });
  else throw new Error("Export backup is waiting and the destination integrity does not verify.");
}

function restore(dest: string, stage: string, backup: string, movedAside: boolean): void {
  if (!movedAside) {
    if (classify(stage) !== "missing") rmSync(stage, { recursive: true, force: true });
    return;
  }
  if (classify(stage) === "dir") {
    for (const entry of readdirSync(stage)) {
      const target = join(dest, entry);
      if (classify(target) !== "missing" && classify(join(backup, entry)) !== "missing") rmSync(target, { force: true });
    }
    rmSync(stage, { recursive: true, force: true });
  }
  if (classify(backup) !== "dir") return;
  for (const entry of readdirSync(backup)) {
    const target = join(dest, entry);
    if (classify(target) === "missing") renameSync(join(backup, entry), target);
  }
  rmSync(backup, { recursive: true, force: true });
}

type LockRow = { pid?: number; token?: string; stage?: string };

function lockPath(parent: string, name: string): string {
  return join(parent, "." + name + ".cgp-export.lock");
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function acquireLock(parent: string, name: string, stage: string, token: string): void {
  const path = lockPath(parent, name);
  const body = JSON.stringify({ pid: process.pid, token, stage });
  const claim = () => writeFileSync(path, body, { flag: "wx" });
  try {
    claim();
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  let row: LockRow;
  try {
    row = JSON.parse(readFileSync(path, "utf8")) as LockRow;
  } catch {
    throw new Error("Export lock is unreadable. Refusing to reclaim it.");
  }
  if (typeof row.pid !== "number" || pidAlive(row.pid)) throw new Error("Another export already owns this destination.");
  const recorded = typeof row.stage === "string" ? resolve(row.stage) : "";
  const prefix = "." + name + ".cgp-staging-";
  if (recorded && dirname(recorded) === resolve(parent) && basename(recorded).startsWith(prefix) && classify(recorded) === "dir") {
    rmSync(recorded, { recursive: true, force: true });
  }
  rmSync(path, { force: true });
  try {
    claim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Another export already owns this destination.");
    throw error;
  }
}

function releaseLock(parent: string, name: string, token: string): void {
  const path = lockPath(parent, name);
  try {
    const row = JSON.parse(readFileSync(path, "utf8")) as LockRow;
    if (row.token === token) rmSync(path, { force: true });
  } catch {
    /* a missing lock must not hide the export result */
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

function entriesOf(directory: string): { name: string; kind: "file" | "dir" | "symlink" | "other" }[] {
  return readdirSync(directory, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    kind: entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other",
  }));
}

function classify(path: string): "missing" | "symlink" | "dir" | "file" | "other" {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return "symlink";
    if (info.isDirectory()) return "dir";
    if (info.isFile()) return "file";
    return "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
