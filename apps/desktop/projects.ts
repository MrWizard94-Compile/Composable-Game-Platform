/**
 * A CMSP project is a directory the user chose. It is not a module id.
 * The folder holds project.json and, once the studio writes one, cgp.lock.json.
 * Modules stay empty until the user pins them. This file does not select a scene provider.
 */

import { existsSync, lstatSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { CompositionProfile } from "../../src/foundations/profile.ts";

const MODULE_ID_RE = /^[a-z][a-z0-9]*(?:\.[a-z0-9][a-z0-9-]*)+$/;
const NAME_RE = /^[\w][\w .,'’()/-]{0,80}$/u;

export const PROJECT_FILE = "project.json";
export const LOCK_FILE = "cgp.lock.json";

export type ProjectPaths = {
  directory: string;
  profilePath: string;
  lockPath: string;
};

export function projectPaths(directory: string): ProjectPaths {
  const root = resolve(directory);
  return {
    directory: root,
    profilePath: join(root, PROJECT_FILE),
    lockPath: join(root, LOCK_FILE),
  };
}

export function profileIdForName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const id = "local." + (slug.length > 0 ? slug : "project");
  return MODULE_ID_RE.test(id) ? id : "local.project";
}

export function displayNameFor(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, " ").slice(0, 81);
  if (NAME_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/[^\w .,'’()/-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 81);
  return NAME_RE.test(cleaned) ? cleaned : "Untitled project";
}

/** A new project pins nothing. The studio discovers providers after the user adds modules. */
export function blankProfile(name: string): CompositionProfile {
  return {
    profileId: profileIdForName(name),
    name: displayNameFor(name),
    description: "Empty project. Add modules in the studio.",
    modules: [],
  };
}

export function rememberProject(recents: readonly string[], directory: string): string[] {
  const root = resolve(directory);
  return [root, ...recents.filter((item) => resolve(item) !== root)].slice(0, 8);
}

function realDirectory(directory: string): ProjectPaths {
  const paths = projectPaths(directory);
  if (!isAbsolute(paths.directory)) throw new Error("Project directory must be absolute.");
  let info;
  try {
    info = lstatSync(paths.directory);
  } catch {
    throw new Error("Project directory does not exist.");
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Project directory must be a real directory.");
  return paths;
}

export function writeBlankProject(directory: string): ProjectPaths & { created: boolean } {
  const paths = realDirectory(directory);
  if (existsSync(paths.profilePath)) {
    const existing = lstatSync(paths.profilePath);
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error("Project profile must be a regular file.");
    return { ...paths, created: false };
  }
  const profile = blankProfile(basename(paths.directory));
  writeFileSync(paths.profilePath, JSON.stringify(profile, null, 2) + "\n", { flag: "wx" });
  return { ...paths, created: true };
}

export function openProjectDirectory(directory: string): ProjectPaths {
  const paths = realDirectory(directory);
  if (!existsSync(paths.profilePath)) throw new Error("That folder has no project.json.");
  const info = lstatSync(paths.profilePath);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("Project profile must be a regular file.");
  return paths;
}
