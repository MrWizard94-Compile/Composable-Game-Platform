/**
 * Reads an export and checks its identity before any package code is imported.
 * A hash in this record is integrity, not a publisher signature.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { sceneError, type SceneDocument } from "./scene.ts";

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const NESTED_NAME = /^modules\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const EXECUTABLE = /\.(?:mjs|js|cjs|wasm|node)$/i;
const MAX_FILES = 256;
const MAX_FILE_BYTES = 32 * 1024 * 1024;

export type ExportModuleRecord = {
  moduleId?: string;
  version?: string;
  file?: string;
  manifest?: string;
  role?: string;
  artifactDigest?: string;
};

export type ExportResourceRecord = {
  moduleId: string;
  path: string;
  file: string;
};

export type InspectedExport = {
  root: string;
  name: string;
  scene: SceneDocument;
  modules: ExportModuleRecord[];
  resources: readonly ExportResourceRecord[];
  /** Bytes hashed for the integrity record. Execution must use these bytes, not a later read. */
  files: ReadonlyMap<string, Uint8Array>;
  actions?: string[];
  policy: "trusted-in-process";
};

export function inspectExport(root: string): InspectedExport {
  const directory = resolve(root);
  const files = integrityFiles(directory);
  const identity = readJson(files.get("cgp-export.json"), "cgp-export.json") as {
    format?: string;
    name?: string;
    modules?: unknown;
    actions?: unknown;
    execution?: unknown;
    resources?: unknown;
  };
  if (identity.format !== "cgp.export/1") throw new Error("Export format is not supported.");
  if (typeof identity.name !== "string" || identity.name.length < 1 || identity.name.length > 80) {
    throw new Error("Export name is invalid.");
  }
  if (identity.execution !== undefined && identity.execution !== "trusted-in-process") {
    throw new Error("Export execution policy is not supported. Isolated execution was not granted.");
  }
  if (!Array.isArray(identity.modules) || identity.modules.length < 1 || identity.modules.length > 32) {
    throw new Error("Export module list is invalid.");
  }
  const modules = identity.modules.map((item) => readModule(item));
  const resources = readResources(identity.resources, files);
  const scene = readJson(files.get("scene.json"), "scene.json") as SceneDocument;
  const problem = sceneError(scene);
  if (problem) throw new Error(problem);
  for (const item of modules) {
    if (typeof item.file === "string") assertListed(directory, item.file, files);
    if (typeof item.manifest === "string") assertListed(directory, item.manifest, files);
  }
  const actions = readActions(identity.actions);
  return {
    root: directory,
    name: identity.name,
    scene,
    modules,
    resources,
    files,
    ...(actions ? { actions } : {}),
    policy: "trusted-in-process",
  };
}

function integrityFiles(root: string): Map<string, Uint8Array> {
  const path = join(root, "export-integrity.json");
  const info = statFile(path, "export-integrity.json");
  if (!info) throw new Error("Export integrity record is required before any package code is imported.");
  let parsed: { format?: string; files?: Record<string, string> };
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as { format?: string; files?: Record<string, string> };
  } catch {
    throw new Error("Export integrity record is invalid.");
  }
  if (parsed.format !== "cgp.export-integrity/1" || !parsed.files || Array.isArray(parsed.files)) {
    throw new Error("Export integrity record is invalid.");
  }
  const names = Object.keys(parsed.files);
  if (names.length < 2 || names.length > MAX_FILES) throw new Error("Export integrity record is invalid.");
  const files = new Map<string, Uint8Array>();
  for (const name of names) {
    if (!ownedPath(name) || typeof parsed.files[name] !== "string" || !/^[0-9a-f]{64}$/.test(parsed.files[name])) {
      throw new Error("Export integrity names a file this export does not own.");
    }
    const full = join(root, name);
    statFile(full, name);
    const bytes = readFileSync(full);
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("Export file is too large: " + name);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== parsed.files[name]) throw new Error("Export file hash does not match: " + name);
    files.set(name, new Uint8Array(bytes));
  }
  if (!files.has("cgp-export.json") || !files.has("scene.json")) {
    throw new Error("Export integrity record does not cover the export identity and scene.");
  }
  for (const name of unexpectedExecutables(root)) {
    if (!files.has(name)) throw new Error("Export contains an unexpected executable: " + name);
  }
  return files;
}

function unexpectedExecutables(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > 8) throw new Error("Export tree is too deep.");
    for (const name of readdirSync(dir)) {
      const childRel = rel ? rel + "/" + name : name;
      const full = join(dir, name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) throw new Error("Export contains a symlink: " + childRel);
      if (info.isDirectory()) {
        walk(full, childRel, depth + 1);
        continue;
      }
      if (info.isFile() && EXECUTABLE.test(name)) found.push(childRel);
    }
  };
  walk(root, "", 0);
  return found;
}

function statFile(path: string, name: string): { size: number } | undefined {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("Export path is not a regular file: " + name);
    return { size: info.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof Error && error.message.startsWith("Export path")) throw error;
    throw error;
  }
}

export function ownedExportPath(name: string): boolean {
  if (FILE_NAME.test(name) || NESTED_NAME.test(name)) return true;
  if (!name.startsWith("packages/")) return false;
  const parts = name.slice("packages/".length).split("/");
  if (parts.length < 2 || parts.length > 9) return false;
  return parts.every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(part));
}

function ownedPath(name: string): boolean {
  return ownedExportPath(name);
}

function readResources(value: unknown, files: Map<string, Uint8Array>): ExportResourceRecord[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) throw new Error("Export resource list is invalid.");
  const rows: ExportResourceRecord[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Export resource list is invalid.");
    const moduleId = (row as { moduleId?: unknown }).moduleId;
    const path = (row as { path?: unknown }).path;
    const file = (row as { file?: unknown }).file;
    if (typeof moduleId !== "string" || typeof path !== "string" || typeof file !== "string") {
      throw new Error("Export resource list is invalid.");
    }
    if (!ownedExportPath(file) || !files.has(file)) throw new Error("Export resource is not in the integrity record: " + file);
    const tree = "packages/" + moduleId + "/" + path;
    const legacy = !file.includes("/") && path === file.slice(moduleId.length + 1) && file.startsWith(moduleId + ".");
    if (file !== tree && !legacy) throw new Error("Export resource path does not match its package file.");
    rows.push({ moduleId, path, file });
  }
  return rows;
}

function assertListed(root: string, name: string, files: Map<string, Uint8Array>): void {
  if (!ownedPath(name) || !files.has(name)) throw new Error("Export module file is not in the integrity record: " + name);
  const full = resolve(root, name);
  const rel = relative(root, full);
  if (rel.startsWith("..") || rel.includes("\0") || rel === "") throw new Error("Export module file escapes the export.");
}

function readJson(bytes: Uint8Array | undefined, name: string): unknown {
  if (!bytes) throw new Error("Export module file is not in the integrity record: " + name);
  return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
}

function readModule(value: unknown): ExportModuleRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Export module pin is invalid.");
  const row = value as ExportModuleRecord;
  if (typeof row.moduleId !== "string" || typeof row.version !== "string") throw new Error("Export module pin is invalid.");
  if (row.role !== undefined && row.role !== "platform") throw new Error("Export module role is invalid.");
  if (row.file !== undefined && typeof row.file !== "string") throw new Error("Export module file is invalid.");
  if (row.manifest !== undefined && typeof row.manifest !== "string") throw new Error("Export module manifest is invalid.");
  return {
    moduleId: row.moduleId,
    version: row.version,
    ...(typeof row.file === "string" ? { file: row.file } : {}),
    ...(typeof row.manifest === "string" ? { manifest: row.manifest } : {}),
    ...(row.role === "platform" ? { role: "platform" as const } : {}),
    ...(typeof row.artifactDigest === "string" ? { artifactDigest: row.artifactDigest } : {}),
  };
}

function readActions(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) throw new Error("Export action list is invalid.");
  if (!value.every((item) => typeof item === "string" && /^[a-z][a-z0-9-]{0,24}$/.test(item))) {
    throw new Error("Export action list is invalid.");
  }
  return value;
}
