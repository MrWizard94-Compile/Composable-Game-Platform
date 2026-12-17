import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isModuleId } from "../src/foundations/manifest.ts";
import { computeArtifactDigest } from "../src/packages/package-format.ts";
import { sceneError, type SceneDocument } from "../src/modules/scene.ts";
import { ownedExportPath } from "../src/modules/export-gate.ts";
import { validatePackagePaths } from "../src/packages/package-format.ts";

export type ExportModule = {
  moduleId: string;
  version: string;
  /** Verified package bytes. Present only when this module is not taken from the bundled registry. */
  source?: Uint8Array;
  fileName?: string;
  /** Package manifest, kept separate from the executable. Normal packages do not embed it. */
  manifest?: Uint8Array;
  manifestName?: string;
  role?: "platform";
  resources?: ExportResource[];
};

export type ExportResource = {
  fileName: string;
  packagePath: string;
  bytes: Uint8Array;
};

export type ExportDocument = { name: string; bytes: Uint8Array };

export type LockedSnapshotModule = {
  entry: { moduleId: string; version: string; artifactDigest: string; runtime: string };
  manifest: { provides?: readonly { capability?: string }[] };
  artifactBytes: Uint8Array;
  files: readonly { path: string; bytes: Uint8Array }[];
};

/** Copies verified snapshot bytes. A missing runtime shell is a refusal, not a bundled substitute. */
export function modulesFromProjectSnapshot(snapshot: { modules: readonly LockedSnapshotModule[] }): ExportModule[] {
  if (snapshot.modules.length < 1 || snapshot.modules.length > 32) throw new Error("Locked export has no package bytes.");
  const shell = snapshot.modules.some((item) => item.manifest.provides?.some((row) => row.capability === "runtime.shell"));
  if (!shell) {
    throw new Error("The project lock does not include a package that provides runtime.shell. Register that package and update the lock. This export will not substitute the bundled shell.");
  }
  return snapshot.modules.map((item) => {
    if (item.entry.runtime !== "javascript-esm") {
      throw new Error("This player export does not include " + item.entry.runtime + " packages.");
    }
    if (computeArtifactDigest(item.artifactBytes) !== item.entry.artifactDigest) {
      throw new Error("Export artifact digest does not match the verified package.");
    }
    const manifest = item.files.find((file) => file.path === "manifest.json")?.bytes;
    if (!manifest) throw new Error("Locked package has no manifest.json: " + item.entry.moduleId);
    const fileName = item.entry.moduleId + ".mjs";
    const manifestName = item.entry.moduleId + ".manifest.json";
    if (!ownedName(fileName) || !ownedName(manifestName)) throw new Error("Export module file name is invalid.");
    const resources: ExportResource[] = [];
    for (const file of item.files) {
      if (file.path === "module.mjs" || file.path === "manifest.json") continue;
      resources.push({
        fileName: resourceName(item.entry.moduleId, file.path),
        packagePath: file.path,
        bytes: file.bytes,
      });
    }
    return {
      moduleId: item.entry.moduleId,
      version: item.entry.version,
      fileName,
      source: item.artifactBytes,
      manifest,
      manifestName,
      ...(resources.length > 0 ? { resources } : {}),
    };
  });
}

export type ExportFailpoint = "after-stage" | "after-first-backup" | "after-move-aside" | "after-first-publish" | "before-cleanup";

export type ExportWriteOptions = {
  /** Replace files named by the previous export's integrity record. Unlisted files stay. */
  replaceOwned?: boolean;
  /** Same as replaceOwned. It does not authorize deleting unlisted user files. */
  overwrite?: boolean;
  failpoint?: ExportFailpoint;
  /** Leave the journal in place, as if the process died after a recorded move. */
  crash?: boolean;
};

const FORMAT = "cgp.export/1";

export async function writeGameExport(
  outDir: string,
  spec: { name: string; modules: ExportModule[]; scene: SceneDocument; actions?: string[]; interactive?: boolean; documents?: ExportDocument[] },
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
  const actions = spec.actions === undefined ? undefined : checkedActions(spec.actions);
  const hasBytes = spec.modules.some((item) => item.source !== undefined || item.fileName !== undefined || item.manifest !== undefined);
  for (const item of spec.modules) {
    const bytes = item.source !== undefined || item.fileName !== undefined || item.manifest !== undefined;
    if (item.role === "platform") {
      if (bytes) throw new Error("A platform runtime is identified by id and version.");
      continue;
    }
    if (!hasBytes) continue;
    if (item.source === undefined || item.fileName === undefined) throw new Error("Export module has no package bytes. Mark a runtime shell as platform or include its artifact.");
    if (!(item.source instanceof Uint8Array) || item.source.byteLength < 1 || item.source.byteLength > 2 * 1024 * 1024) {
      throw new Error("Export module bytes are invalid.");
    }
    if (!ownedName(item.fileName)) throw new Error("Export module file name is invalid.");
    if (item.manifest !== undefined || item.manifestName !== undefined) {
      if (!(item.manifest instanceof Uint8Array) || item.manifest.byteLength < 2 || typeof item.manifestName !== "string" || !ownedName(item.manifestName)) {
        throw new Error("Export module manifest is invalid.");
      }
    }
  }
  const documents = spec.documents ?? [];
  if (documents.length > 8) throw new Error("Export document list is invalid.");
  const taken = new Set<string>(["cgp-export.json", "scene.json", "player.mjs", "export-integrity.json"]);
  for (const item of spec.modules) {
    if (item.fileName) taken.add(item.fileName);
    if (item.manifestName) taken.add(item.manifestName);
    for (const resource of item.resources ?? []) {
      if (!ownedExportPath(resource.fileName) || taken.has(resource.fileName)) throw new Error("Export resource name is invalid: " + resource.packagePath);
      if (!(resource.bytes instanceof Uint8Array) || resource.bytes.byteLength < 1 || resource.bytes.byteLength > 2 * 1024 * 1024) {
        throw new Error("Export will not omit package resource " + resource.packagePath + " and its bytes are not usable.");
      }
      taken.add(resource.fileName);
    }
  }
  for (const document of documents) {
    if (!document || !ownedName(document.name) || taken.has(document.name)) throw new Error("Export document name is invalid.");
    if (!(document.bytes instanceof Uint8Array) || document.bytes.byteLength < 2 || document.bytes.byteLength > 2 * 1024 * 1024) {
      throw new Error("Export document bytes are invalid.");
    }
    taken.add(document.name);
  }
  const dest = resolve(outDir);
  if (dest === dirname(dest)) throw new Error("Export destination cannot be a filesystem root.");
  const parent = dirname(dest);
  const name = basename(dest);
  if (!name || name === "." || name === "..") throw new Error("Export destination name is invalid.");
  const parentKind = classify(parent);
  if (parentKind === "missing") throw new Error("Export destination parent does not exist.");
  if (parentKind !== "dir") throw new Error("Export destination parent is not a real directory.");
  const replace = options.replaceOwned === true || options.overwrite === true;
  const token = randomBytes(8).toString("hex");
  const stage = join(parent, "." + name + ".cgp-staging-" + randomBytes(4).toString("hex"));
  const backup = join(parent, "." + name + ".cgp-backup");
  const journalPath = join(parent, "." + name + ".cgp-journal");
  acquireLock(parent, name, stage, token);
  let movedAside = false;
  try {
    rollbackJournal(parent, name, journalPath, dest, backup);
    recover(parent, name, dest);
    const existing = classify(dest);
    if (existing !== "missing" && existing !== "dir") throw new Error("Export path is not a real directory.");
    if (existing === "dir" && !replace) throw new Error("Export destination already exists. Pass overwrite to replace that CMSP export.");
    mkdirSync(stage);
    await buildInto(stage, { ...spec, actions });
    verifyExport(stage);
    if (options.failpoint === "after-stage") throw new Error("Injected export failure after staging.");
    if (existing === "missing") {
      renameSync(stage, dest);
      return;
    }
    const owned = ownedFiles(dest);
    if (!owned) throw new Error("Export destination has no verified integrity record. Refusing to delete it.");
    const present = entriesOf(dest);
    assertNoSymlink(dest);
    const foreign = present.filter((entry) => !owned.has(entry.name)).map((entry) => entry.name);
    const staged = entriesOf(stage).map((entry) => entry.name);
    const stagedFiles = namesIn(stage);
    if (stagedFiles.some((fileName) => fileName.startsWith("packages/")) && foreign.includes("packages") && ![...owned].some((name) => name.startsWith("packages/"))) {
      throw new Error("A user directory occupies an export path: packages. Refusing to delete it.");
    }
    for (const fileName of staged) {
      if (foreign.includes(fileName)) throw new Error("A user file occupies an export path: " + fileName + ". Refusing to delete it.");
    }
    if (classify(backup) !== "missing") throw new Error("An export backup is already present.");
    mkdirSync(backup);
    const journal: Journal = { dest, backup, stage, token, committed: false, ops: [] };
    const remember = () => writeFileSync(journalPath, JSON.stringify(journal) + "\n");
    for (const fileName of owned) {
      const from = join(dest, fileName);
      if (classify(from) === "missing") continue;
      journal.ops.push({ op: "backup", name: fileName });
      remember();
      moveOwnedFile(from, join(backup, fileName));
      if (options.failpoint === "after-first-backup") throw new Error("Injected export failure after the first backup move.");
    }
    movedAside = true;
    if (options.failpoint === "after-move-aside") throw new Error("Injected export failure after moving the previous export aside.");
    const backed = new Set(journal.ops.filter((item) => item.op === "backup").map((item) => item.name));
    for (const fileName of stagedFiles) {
      journal.ops.push({ op: "publish", name: fileName, replaced: backed.has(fileName) });
      remember();
      moveOwnedFile(join(stage, fileName), join(dest, fileName));
      if (options.failpoint === "after-first-publish") throw new Error("Injected export failure after the first replacement move.");
    }
    journal.committed = true;
    remember();
    if (options.failpoint === "before-cleanup") throw new Error("Injected export failure before cleanup.");
    rmSync(stage, { recursive: true, force: true });
    rmSync(backup, { recursive: true, force: true });
    rmSync(journalPath, { force: true });
    movedAside = false;
  } catch (error) {
    if (!options.crash) rollbackJournal(parent, name, journalPath, dest, backup);
    if (!options.crash && !movedAside && classify(journalPath) !== "file" && classify(stage) !== "missing") {
      rmSync(stage, { recursive: true, force: true });
    }
    throw error;
  } finally {
    releaseLock(parent, name, token);
  }
}

async function buildInto(
  directory: string,
  spec: { name: string; modules: ExportModule[]; scene: SceneDocument; actions?: string[]; interactive?: boolean; documents?: ExportDocument[] },
): Promise<void> {
  const identity: {
    format: string;
    name: string;
    version: string;
    modules: { moduleId: string; version: string; file?: string; manifest?: string; role?: "platform"; artifactDigest?: string }[];
    entry: string;
    runtime: string;
    note: string;
    execution: "trusted-in-process";
    actions?: string[];
    interactive?: boolean;
    resources?: { moduleId: string; path: string; file: string }[];
  } = {
    format: FORMAT,
    name: spec.name,
    version: "1.0.0",
    execution: "trusted-in-process",
    modules: spec.modules.map((item) => {
      if (item.role === "platform") return { moduleId: item.moduleId, version: item.version, role: "platform" as const };
      if (!item.fileName) return { moduleId: item.moduleId, version: item.version };
      return {
        moduleId: item.moduleId,
        version: item.version,
        file: item.fileName,
        ...(item.manifestName ? { manifest: item.manifestName } : {}),
        ...(item.source ? { artifactDigest: computeArtifactDigest(item.source) } : {}),
      };
    }),
    entry: "player.mjs",
    runtime: "node22",
    note: "node player.mjs needs Node 22 and is not a Windows executable. CMSP Player opens this folder with --export, or the desktop build opens it with --play. Neither opens the studio. Package JavaScript runs only after Run, in-process, and is not a sandbox.",
  };
  const resources = spec.modules.flatMap((item) => (item.resources ?? []).map((resource) => ({
    moduleId: item.moduleId,
    path: resource.packagePath,
    file: resource.fileName,
  })));
  if (resources.length > 0) identity.resources = resources;
  if (spec.actions) identity.actions = spec.actions;
  if (spec.interactive === true) identity.interactive = true;
  writeFileSync(join(directory, "cgp-export.json"), JSON.stringify(identity, null, 2) + "\n");
  writeFileSync(join(directory, "scene.json"), JSON.stringify(spec.scene, null, 2) + "\n");
  for (const item of spec.modules) {
    if (item.source && item.fileName) writeFileSync(join(directory, item.fileName), item.source);
    if (item.manifest && item.manifestName) writeFileSync(join(directory, item.manifestName), item.manifest);
    for (const resource of item.resources ?? []) {
      const path = join(directory, resource.fileName);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, resource.bytes);
    }
  }
  for (const document of spec.documents ?? []) writeFileSync(join(directory, document.name), document.bytes);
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
  const names = [
    "cgp-export.json",
    "scene.json",
    "player.mjs",
    ...spec.modules.flatMap((item) => [
      item.fileName,
      item.manifestName,
      ...(item.resources ?? []).map((resource) => resource.fileName),
    ].filter((name): name is string => typeof name === "string")),
    ...(spec.documents ?? []).map((document) => document.name),
  ];
  const files: Record<string, string> = {};
  for (const name of names) files[name] = sha(readFileSync(join(directory, name)));
  const integrity = { format: "cgp.export-integrity/1", files };
  writeFileSync(join(directory, "export-integrity.json"), JSON.stringify(integrity, null, 2) + "\n");
}

function verifyExport(directory: string): void {
  const integrity = JSON.parse(readFileSync(join(directory, "export-integrity.json"), "utf8")) as {
    format?: string;
    files?: Record<string, string>;
  };
  if (integrity.format !== "cgp.export-integrity/1" || !integrity.files) throw new Error("Export integrity record is invalid.");
  const names = Object.keys(integrity.files);
  if (names.length < 3 || names.length > 256) throw new Error("Export integrity record is invalid.");
  for (const name of names) {
    if (!ownedExportPath(name)) throw new Error("Export integrity names a file this export does not own.");
    const bytes = readFileSync(join(directory, name));
    if (bytes.byteLength < 1) throw new Error("Export file is empty: " + name);
    if (integrity.files[name] !== sha(bytes)) throw new Error("Export file hash does not match: " + name);
  }
  for (const name of ["cgp-export.json", "scene.json", "player.mjs"]) {
    if (!integrity.files[name]) throw new Error("Export file hash does not match: " + name);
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
    if (!ownedExportPath(name)) return undefined;
    const path = join(directory, name);
    if (classify(path) !== "file") return undefined;
    if (integrity.files[name] !== sha(readFileSync(path))) return undefined;
  }
  return new Set([...names, "export-integrity.json"]);
}

type Journal = {
  dest: string;
  backup: string;
  stage: string;
  token: string;
  committed?: boolean;
  ops: { op: "backup" | "publish"; name: string; replaced?: boolean }[];
};

function resourceName(moduleId: string, packagePath: string): string {
  const problems = validatePackagePaths([packagePath]);
  if (problems.length > 0 || packagePath.split("/").length > 8) {
    throw new Error("Export will not omit package resource " + packagePath + " and its path is not a package path.");
  }
  const fileName = "packages/" + moduleId + "/" + packagePath;
  if (!ownedExportPath(fileName)) throw new Error("Export resource name is invalid: " + packagePath);
  return fileName;
}

function ownedName(name: string): boolean {
  return name === "export-integrity.json" || /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
}

function checkedActions(actions: string[]): string[] {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 16) throw new Error("Export action list is invalid.");
  if (!actions.every((item) => typeof item === "string" && /^[a-z][a-z0-9-]{0,24}$/.test(item))) throw new Error("Export action list is invalid.");
  return actions;
}

function rollbackJournal(parent: string, name: string, path: string, dest: string, backup: string): void {
  if (classify(path) !== "file") return;
  const journal = readJournal(parent, name, path, dest, backup);
  if (journal.committed === true) {
    try {
      verifyExport(journal.dest);
    } catch {
      throw new Error("Committed export does not verify. The backup was kept.");
    }
    if (classify(journal.stage) !== "missing") rmSync(journal.stage, { recursive: true, force: true });
    if (classify(journal.backup) !== "missing") rmSync(journal.backup, { recursive: true, force: true });
    rmSync(path, { force: true });
    return;
  }
  for (const op of [...journal.ops].reverse()) {
    if (!op || (op.op !== "backup" && op.op !== "publish") || !ownedExportPath(op.name)) {
      throw new Error("Export journal names a file this export does not own.");
    }
    const destFile = join(journal.dest, op.name);
    const backupFile = join(journal.backup, op.name);
    if (op.op === "publish") {
      if (typeof op.replaced !== "boolean") throw new Error("Export journal publish is missing its replacement flag.");
      if (classify(destFile) !== "file") continue;
      if (op.replaced) {
        if (classify(backupFile) !== "file") throw new Error("Export rollback would discard the only copy of " + op.name + ".");
        rmSync(destFile, { force: true });
      } else {
        rmSync(destFile, { force: true });
      }
    } else if (classify(backupFile) === "file" && classify(destFile) === "missing") {
      moveOwnedFile(backupFile, destFile);
    }
  }
  if (classify(journal.stage) !== "missing") rmSync(journal.stage, { recursive: true, force: true });
  if (classify(journal.backup) === "dir" && containsFile(journal.backup)) {
    throw new Error("Export rollback could not restore every backed up file.");
  }
  if (classify(journal.backup) !== "missing") rmSync(journal.backup, { recursive: true, force: true });
  rmSync(path, { force: true });
}

function readJournal(parent: string, name: string, path: string, dest: string, backup: string): Journal {
  let journal: Journal;
  try {
    journal = JSON.parse(readFileSync(path, "utf8")) as Journal;
  } catch {
    throw new Error("Export journal is unreadable. Refusing to guess which files to restore.");
  }
  if (!journal || !Array.isArray(journal.ops) || typeof journal.token !== "string" || !/^[0-9a-f]{16}$/.test(journal.token)) {
    throw new Error("Export journal token does not match this destination.");
  }
  if (resolve(journal.dest) !== resolve(dest) || resolve(journal.backup) !== resolve(backup)) {
    throw new Error("Export journal destination does not match.");
  }
  if (!insideParent(parent, journal.stage) || !basename(journal.stage).startsWith("." + name + ".cgp-staging-")) {
    throw new Error("Export journal stage does not match.");
  }
  return journal;
}

function insideParent(parent: string, target: string): boolean {
  if (typeof target !== "string" || target.length < 1) return false;
  const rel = relative(resolve(parent), resolve(target));
  return rel === basename(target) && rel !== "" && !rel.startsWith("..");
}

function recover(parent: string, name: string, dest: string): void {
  const backup = join(parent, "." + name + ".cgp-backup");
  const backupKind = classify(backup);
  if (backupKind === "missing") return;
  if (backupKind !== "dir") throw new Error("Export backup is not a directory.");
  const destKind = classify(dest);
  if (destKind === "missing") {
    if (!isExportDir(backup)) throw new Error("Export backup is not a CMSP export.");
    renameSync(backup, dest);
    return;
  }
  if (destKind !== "dir") throw new Error("Export destination is not a real directory, and a backup is waiting.");
  for (const entry of readdirSync(backup, { withFileTypes: true })) {
    const source = join(backup, entry.name);
    const target = join(dest, entry.name);
    if (entry.isSymbolicLink()) throw new Error("Export backup contains a symlink. Refusing to restore it.");
    if (entry.isDirectory()) {
      if (classify(target) === "missing") mkdirSync(target);
      if (classify(target) !== "dir") throw new Error("Export backup cannot restore " + entry.name + ".");
      restoreTree(source, target);
      continue;
    }
    if (entry.isFile() && classify(target) === "missing") renameSync(source, target);
  }
  if (ownedFiles(dest)) rmSync(backup, { recursive: true, force: true });
  else throw new Error("Export backup is waiting and the destination integrity does not verify.");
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

function namesIn(directory: string): string[] {
  const found: string[] = [];
  const walk = (current: string, rel: string, depth: number): void => {
    if (depth > 12) throw new Error("Export tree is too deep.");
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const next = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isSymbolicLink()) throw new Error("Export tree contains a symlink: " + next);
      if (entry.isDirectory()) {
        walk(join(current, entry.name), next, depth + 1);
        continue;
      }
      if (!entry.isFile()) throw new Error("Export tree contains a special file: " + next);
      found.push(next);
    }
  };
  walk(directory, "", 0);
  return found;
}

function moveOwnedFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  renameSync(from, to);
}

function assertNoSymlink(directory: string, depth = 0): void {
  if (depth > 12) throw new Error("Export tree is too deep.");
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Export destination contains a symlink. Refusing to delete it.");
    if (entry.isDirectory()) assertNoSymlink(join(directory, entry.name), depth + 1);
  }
}

function containsFile(directory: string): boolean {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.isFile()) return true;
    if (entry.isDirectory() && containsFile(join(directory, entry.name))) return true;
  }
  return false;
}

function restoreTree(from: string, to: string): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isSymbolicLink()) throw new Error("Export backup contains a symlink. Refusing to restore it.");
    if (entry.isDirectory()) {
      if (classify(target) === "missing") mkdirSync(target);
      if (classify(target) !== "dir") throw new Error("Export backup cannot restore " + entry.name + ".");
      restoreTree(source, target);
      continue;
    }
    if (entry.isFile() && classify(target) === "missing") renameSync(source, target);
  }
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
