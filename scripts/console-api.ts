import type { IncomingMessage, ServerResponse } from "node:http";
import {
  closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseStrictJson, computeArtifactDigest } from "../src/packages/package-format.ts";
import { validateReleasePackageDirectory } from "../src/packages/package-directory.ts";
import { readLocalCatalog, registerStagedPackage, verifyLocalStore, acquireCompositionLease, releaseCompositionLease, listCompositionLeases, resolveLocalPackage } from "../src/packages/local-store.ts";
import { createProjectLock, resolveProjectLock, snapshotProjectLock } from "../src/packages/project-lock.ts";
import { validateProfile } from "../src/foundations/profile.ts";
import { validateManifest } from "../src/foundations/manifest.ts";
import { satisfies } from "../src/foundations/semver.ts";
import { isModuleId } from "../src/foundations/manifest.ts";
import { sceneError, type SceneDocument } from "../src/modules/scene.ts";
import { modulesFromProjectSnapshot, writeGameExport } from "./write-export.ts";
import { discoverInstalledProviders, manifestDiscoveryRecord, readAuthoringDocument } from "../src/modules/installed-providers.ts";

export type ConsoleApiOptions = {
  storeDirectory?: string;
  profilePath?: string;
  lockPath?: string;
  stagingDirectory?: string;
};
type Config = Required<Pick<ConsoleApiOptions, "storeDirectory">> & Omit<ConsoleApiOptions, "storeDirectory">;

const BODY_LIMIT = 16 * 1024;
const FILE_LIMIT = 2 * 1024 * 1024;
const SNAPSHOT_LIMIT = 32 * 1024 * 1024;
const SESSION_CAP = 4;

type SessionFile = { path: string; bytes: Uint8Array };
type LiveSession = {
  sessionId: string;
  leaseId: string;
  token: string;
  totalBytes: number;
  trust: "pending" | "authorized";
  releaseState: "idle" | "releasing" | "release-failed";
  modules: Array<{
    moduleId: string;
    version: string;
    runtime: string;
    artifactDigest: string;
    manifest: unknown;
    bytes: Uint8Array;
    files: SessionFile[];
  }>;
};

/** Relative package path. Rejects traversal, absolute paths, and backslashes. */
export function resourcePathError(path: string): string | undefined {
  if (typeof path !== "string" || path.length === 0 || path.length > 240) return "Resource path is invalid.";
  if (path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path)) return "Resource path must be relative.";
  if (path.includes("\\") || path.includes("\0")) return "Resource path is invalid.";
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return "Resource path is invalid.";
  return undefined;
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !rel.startsWith(sep));
}
function configOf(options: ConsoleApiOptions): Config {
  const path = (value?: string) => value ? resolve(process.cwd(), value) : undefined;
  const storeDirectory = path(options.storeDirectory ?? process.env.CGP_STORE_DIR) ?? resolve(".cgp-store");
  const profilePath = path(options.profilePath ?? process.env.CGP_PROJECT_PROFILE);
  const lockPath = path(options.lockPath ?? process.env.CGP_PROJECT_LOCK);
  const stagingDirectory = path(options.stagingDirectory ?? process.env.CGP_STAGING_DIR);
  if (profilePath && lockPath && profilePath === lockPath) throw new Error("Project profile and lockfile paths must be different.");
  if (profilePath && within(storeDirectory, profilePath)) throw new Error("Project profile must not be stored inside the content store.");
  if (lockPath && within(storeDirectory, lockPath)) throw new Error("Project lockfile must not be stored inside the content store.");
  return { storeDirectory, profilePath, lockPath, stagingDirectory };
}
function json(response: ServerResponse, status: number, value: unknown): void {
  const bytes = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": bytes.byteLength,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(bytes);
}
function raw(response: ServerResponse, body: Uint8Array, type: string): void {
  response.writeHead(200, {
    "content-type": type,
    "content-length": body.byteLength,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}
function savePathFor(profilePath: string): string {
  return profilePath.endsWith(".json") ? profilePath.slice(0, -".json".length) + ".save.json" : profilePath + ".save.json";
}
function scenePathFor(profilePath: string): string {
  return profilePath.endsWith(".json") ? profilePath.slice(0, -".json".length) + ".scene.json" : profilePath + ".scene.json";
}
function exportDirFor(profilePath: string): string {
  const stem = basename(profilePath).endsWith(".json") ? basename(profilePath).slice(0, -".json".length) : basename(profilePath);
  return join(dirname(profilePath), stem + ".export");
}
function isSaveDocument(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => !["foundationsApi", "profileName", "fingerprint", "slices"].includes(key))) return false;
  if (typeof record.foundationsApi !== "string" || typeof record.profileName !== "string" || typeof record.fingerprint !== "string") return false;
  if (!Array.isArray(record.slices) || record.slices.length > 64) return false;
  return record.slices.every((slice) => {
    if (!slice || typeof slice !== "object" || Array.isArray(slice)) return false;
    const row = slice as Record<string, unknown>;
    return typeof row.moduleId === "string" && isModuleId(row.moduleId) && typeof row.version === "string" && row.version.length <= 32 && "payload" in row;
  });
}
function strictFile(path: string): unknown {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("Configured JSON path must be a regular file, not a symlink.");
  if (info.size > FILE_LIMIT) throw new Error("Configured project JSON exceeds the 2 MiB limit.");
  const parsed = parseStrictJson(new Uint8Array(readFileSync(path)), path);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}
function projectProfile(config: Config) {
  if (!config.profilePath) throw new Error("Project profile is not configured. Start with --profile <project.json>.");
  const checked = validateProfile(strictFile(config.profilePath));
  if (!checked.ok) throw new Error("Project profile validation failed: " + checked.errors.map((item) => item.message).join("; "));
  return checked.profile;
}
function projectLock(config: Config) {
  if (!config.lockPath) throw new Error("Project lockfile path is not configured. Start with --lock <cgp.lock.json>.");
  return strictFile(config.lockPath);
}
async function readStoreManifest(storeDirectory: string, moduleId: string, version: string) {
  const resolved = await resolveLocalPackage(storeDirectory, moduleId, version);
  if (!resolved) throw new Error(moduleId + "@" + version + " is not in the store.");
  const parsed = parseStrictJson(new Uint8Array(readFileSync(join(resolved.objectDirectory, "manifest.json"))), "manifest.json");
  if (!parsed.ok) throw new Error(parsed.error);
  const checked = validateManifest(parsed.value);
  if (!checked.ok) throw new Error("Stored manifest is invalid: " + checked.errors.map((item) => item.message).join("; "));
  if (checked.manifest.moduleId !== moduleId || checked.manifest.version !== version) {
    throw new Error("Stored manifest does not match " + moduleId + "@" + version + ".");
  }
  return { resolved, manifest: checked.manifest };
}
type Pin = { moduleId: string; version: string };

async function compositionPins(storeDirectory: string, moduleId: string, version: string, current: readonly Pin[]): Promise<Pin[]> {
  const selected = await readStoreManifest(storeDirectory, moduleId, version);
  const selectedCaps = new Set(selected.manifest.provides.map((item) => item.capability));
  const pins: Pin[] = [];
  for (const pin of current) {
    if (pin.moduleId === moduleId) continue;
    const existing = await readStoreManifest(storeDirectory, pin.moduleId, pin.version);
    const overlap = existing.manifest.provides.filter((item) => selectedCaps.has(item.capability)).map((item) => item.capability);
    if (overlap.length === 0) {
      pins.push({ moduleId: pin.moduleId, version: pin.version });
      continue;
    }
    const extras = existing.manifest.provides.filter((item) => !selectedCaps.has(item.capability)).map((item) => item.capability);
    if (extras.length > 0) {
      throw new Error(
        "Replacing " + moduleId + "@" + version + " overlaps " + pin.moduleId + "@" + pin.version
        + " on " + overlap.join(", ") + " and would drop " + extras.join(", ")
        + ". Keep that module or replace those capabilities explicitly.",
      );
    }
  }
  const stack: string[] = [];
  const visit = async (id: string, pinnedVersion: string): Promise<void> => {
    if (pins.some((item) => item.moduleId === id)) return;
    if (stack.includes(id)) throw new Error("Capability requirements cycle through " + [...stack, id].join(" -> ") + ".");
    if (stack.length > 32) throw new Error("Capability requirements are too deep.");
    stack.push(id);
    const row = id === moduleId && pinnedVersion === version ? selected : await readStoreManifest(storeDirectory, id, pinnedVersion);
    for (const requirement of row.manifest.requires) {
      if (requirement.optional) continue;
      const satisfied = await pinsProviding(storeDirectory, pins, requirement.capability, requirement.version);
      if (satisfied.length > 1) {
        throw new Error("Capability " + requirement.capability + " is provided by more than one selected package: " + satisfied.join(", ") + ". The project will not choose one.");
      }
      if (satisfied.length === 1) continue;
      const self = row.manifest.provides.some((item) => item.capability === requirement.capability && satisfies(item.version, requirement.version));
      if (self) continue;
      const matches: Pin[] = [];
      for (const entry of readLocalCatalog(storeDirectory).entries) {
        if (requirement.moduleId && entry.moduleId !== requirement.moduleId) continue;
        const candidate = await readStoreManifest(storeDirectory, entry.moduleId, entry.version);
        const provided = candidate.manifest.provides.some((item) => item.capability === requirement.capability && satisfies(item.version, requirement.version));
        if (provided) matches.push({ moduleId: entry.moduleId, version: entry.version });
      }
      if (matches.length !== 1) {
        const listed = matches.map((item) => item.moduleId + "@" + item.version).join(", ") || "none";
        throw new Error("The project needs exactly one installed package that provides " + requirement.capability + " " + requirement.version + ". Found: " + listed + ".");
      }
      const match = matches[0];
      if (!match) continue;
      const already = pins.find((item) => item.moduleId === match.moduleId);
      if (already && already.version !== match.version) {
        throw new Error("The project already selected " + match.moduleId + "@" + already.version + ", which does not satisfy " + requirement.capability + " " + requirement.version + ".");
      }
      await visit(match.moduleId, match.version);
    }
    stack.pop();
    if (!pins.some((item) => item.moduleId === id)) pins.push({ moduleId: id, version: pinnedVersion });
  };
  await visit(moduleId, version);
  const claimed = new Map<string, string>();
  for (const pin of pins) {
    const row = pin.moduleId === moduleId && pin.version === version ? selected : await readStoreManifest(storeDirectory, pin.moduleId, pin.version);
    for (const cap of row.manifest.provides) {
      const label = pin.moduleId + "@" + pin.version;
      const prior = claimed.get(cap.capability);
      if (prior) throw new Error("Capability " + cap.capability + " is provided by both " + prior + " and " + label + ". The project will not choose one.");
      claimed.set(cap.capability, label);
    }
  }
  pins.sort((left, right) => left.moduleId < right.moduleId ? -1 : left.moduleId > right.moduleId ? 1 : left.version < right.version ? -1 : left.version > right.version ? 1 : 0);
  return pins;
}

async function pinsProviding(storeDirectory: string, pins: readonly Pin[], capability: string, range: string): Promise<string[]> {
  const found: string[] = [];
  for (const pin of pins) {
    const row = await readStoreManifest(storeDirectory, pin.moduleId, pin.version);
    if (row.manifest.provides.some((item) => item.capability === capability && satisfies(item.version, range))) {
      found.push(pin.moduleId + "@" + pin.version);
    }
  }
  return found;
}
function writeLock(path: string, content: string, mode: "create" | "update"): void {
  const parent = dirname(path);
  const parentInfo = lstatSync(parent);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) throw new Error("Lockfile parent must be an existing real directory.");
  if (existsSync(path)) {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("Existing lockfile path is not a regular file.");
    if (mode === "create") throw new Error("Lockfile already exists. Use Update lockfile to replace it.");
  } else if (mode === "update") throw new Error("Cannot update a lockfile that does not exist; create it first.");

  const temporary = join(parent, "." + basename(path) + "." + randomUUID() + ".tmp");
  const descriptor = openSync(temporary, "wx", 0o644);
  try {
    writeFileSync(descriptor, content);
    fsyncSync(descriptor);
    closeSync(descriptor);
    if (mode === "create") {
      linkSync(temporary, path); // atomic create; fails if another writer won the race
      unlinkSync(temporary);
    } else {
      renameSync(temporary, path); // same-directory atomic replacement
    }
    try {
      const dir = openSync(parent, "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch { /* Some filesystems do not support directory fsync. */ }
  } catch (error) {
    try { closeSync(descriptor); } catch {}
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}
async function requestBody(request: IncomingMessage, limit = BODY_LIMIT): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.byteLength;
    if (length > limit) throw new Error(limit === BODY_LIMIT ? "Request JSON exceeds 16 KiB." : "Request JSON exceeds 1 MiB.");
    chunks.push(bytes);
  }
  const parsed = parseStrictJson(new Uint8Array(Buffer.concat(chunks)), "API request");
  if (!parsed.ok) throw new Error(parsed.error);
  if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) throw new Error("Request body must be a JSON object.");
  return parsed.value as Record<string, unknown>;
}
function requireLoopback(request: IncomingMessage): void {
  const host = request.headers.host;
  if (!host) throw new Error("API only accepts loopback requests.");
  const hostname = host.replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) throw new Error("API only accepts loopback requests.");
}
function requireLocalSameOrigin(request: IncomingMessage): void {
  requireLoopback(request);
  const host = request.headers.host ?? "";
  const origin = request.headers.origin;
  if (!origin) throw new Error("Mutating API calls require a same-origin browser request.");
  let parsed: URL;
  try { parsed = new URL(origin); } catch { throw new Error("Invalid request origin."); }
  if (parsed.protocol !== "http:" || parsed.host.toLowerCase() !== host.toLowerCase()) throw new Error("Cross-origin API request refused.");
}
async function stagingEntries(config: Config) {
  if (!config.stagingDirectory) return [];
  const info = lstatSync(config.stagingDirectory);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Staging root must be a real directory.");
  const results = [];
  for (const name of readdirSync(config.stagingDirectory).sort()) {
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) continue;
    const path = join(config.stagingDirectory, name);
    const item = lstatSync(path);
    if (item.isSymbolicLink() || !item.isDirectory()) continue;
    const checked = await validateReleasePackageDirectory(path);
    results.push(checked.ok ? {
      name, valid: true, moduleId: checked.package.moduleId, version: checked.package.version,
      runtime: checked.package.descriptor.runtime.kind, packageTreeDigest: checked.package.packageTreeDigest,
      artifactDigest: checked.package.artifactDigest, files: checked.package.files,
    } : { name, valid: false, errors: checked.errors });
  }
  return results;
}

export function createConsoleApiHandler(options: ConsoleApiOptions = {}) {
  let config = configOf(options);
  const sessions = new Map<string, LiveSession>();
  function rebind(next: ConsoleApiOptions): void {
    if (sessions.size > 0) throw new Error("Release the stored session before opening another project.");
    config = configOf({
      storeDirectory: next.storeDirectory ?? config.storeDirectory,
      profilePath: next.profilePath,
      lockPath: next.lockPath,
      stagingDirectory: next.stagingDirectory ?? config.stagingDirectory,
    });
  }
  async function releaseSession(sessionId: string): Promise<{ released: boolean; state: "absent" | "releasing" | "release-failed" }> {
    const session = sessions.get(sessionId);
    if (!session) return { released: false, state: "absent" };
    if (session.releaseState === "releasing") return { released: false, state: "releasing" };
    session.releaseState = "releasing";
    try {
      await releaseCompositionLease(config.storeDirectory, session.leaseId, session.token);
      sessions.delete(sessionId);
      return { released: true, state: "absent" };
    } catch (error) {
      session.releaseState = "release-failed";
      throw error;
    }
  }
  const handler = async (request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> => {
    try {
      const method = request.method ?? "GET";
      if (method === "GET" && pathname === "/api/status") {
        let storeExists = false;
        try { const info = lstatSync(config.storeDirectory); storeExists = info.isDirectory() && !info.isSymbolicLink(); } catch {}
        json(response, 200, {
          ok: true, storeDirectory: config.storeDirectory, storeExists,
          profileConfigured: !!config.profilePath, profilePath: config.profilePath ?? null,
          lockConfigured: !!config.lockPath, lockPath: config.lockPath ?? null,
          lockExists: !!config.lockPath && existsSync(config.lockPath),
          stagingConfigured: !!config.stagingDirectory, stagingDirectory: config.stagingDirectory ?? null,
          openSessions: sessions.size,
        });
        return;
      }
      if (method === "GET" && pathname === "/api/store/catalog") {
        const catalog = readLocalCatalog(config.storeDirectory);
        json(response, 200, { ok: true, schema: catalog.schema, entries: catalog.entries, verification: "not-checked" });
        return;
      }
      if (method === "GET" && pathname === "/api/providers") {
        const catalog = readLocalCatalog(config.storeDirectory);
        if (catalog.entries.length === 0) {
          json(response, 200, { ok: true, providers: [] });
          return;
        }
        const report = await verifyLocalStore(config.storeDirectory);
        const failed = new Set(report.errors.map((item) => item.moduleId + "\0" + item.version));
        const manifests: NonNullable<ReturnType<typeof manifestDiscoveryRecord>>[] = [];
        for (const entry of catalog.entries) {
          if (failed.has(entry.moduleId + "\0" + entry.version)) continue;
          try {
            const resolved = await resolveLocalPackage(config.storeDirectory, entry.moduleId, entry.version);
            if (!resolved) continue;
            const parsed = parseStrictJson(new Uint8Array(readFileSync(join(resolved.objectDirectory, "manifest.json"))), "manifest.json");
            if (!parsed.ok) continue;
            const record = manifestDiscoveryRecord(parsed.value);
            if (!record || record.manifest.moduleId !== entry.moduleId || record.manifest.version !== entry.version) continue;
            const authoringPath = join(resolved.objectDirectory, "authoring.json");
            if (existsSync(authoringPath)) {
              const info = lstatSync(authoringPath);
              if (info.isSymbolicLink() || !info.isFile() || info.size > 65536) continue;
              const authoring = parseStrictJson(new Uint8Array(readFileSync(authoringPath)), "authoring.json");
              if (!authoring.ok) continue;
              const surface = readAuthoringDocument(authoring.value);
              if (!surface || surface.capability !== "cgp.scene") continue;
              record.surface = surface;
            }
            manifests.push(record);
          } catch {
            continue;
          }
        }
        const providers = discoverInstalledProviders(manifests.map((item) => item.manifest), "cgp.scene", "^1.0.0").map((choice) => {
          const record = manifests.find((item) => item.manifest.moduleId === choice.moduleId && item.manifest.version === choice.moduleVersion);
          return { ...choice, surface: record?.surface };
        });
        json(response, 200, { ok: true, providers });
        return;
      }
      if (method === "GET" && pathname === "/api/store/verify") {
        const report = await verifyLocalStore(config.storeDirectory);
        json(response, 200, { ok: true, integrityOk: report.errors.length === 0, ...report });
        return;
      }
      if (method === "GET" && pathname === "/api/store/staging") {
        json(response, 200, { ok: true, configured: !!config.stagingDirectory, packages: await stagingEntries(config) });
        return;
      }
      if (method === "GET" && pathname === "/api/project") {
        if (!config.profilePath) throw new Error("Project profile is not configured. Start with --profile <project.json>.");
        const lockExists = !!config.lockPath && existsSync(config.lockPath);
        let lockPreview: unknown = null;
        let lockError: string | null = null;
        if (lockExists && config.lockPath) {
          try { lockPreview = strictFile(config.lockPath); }
          catch (error) { lockError = error instanceof Error ? error.message : String(error); }
        }
        if (!existsSync(config.profilePath)) {
          json(response, 200, {
            ok: true, profile: null, profilePath: config.profilePath, lockPath: config.lockPath ?? null,
            lockExists, lockPreview, lockError,
          });
          return;
        }
        const profile = projectProfile(config);
        json(response, 200, {
          ok: true, profile, profilePath: config.profilePath, lockPath: config.lockPath ?? null,
          lockExists, lockPreview, lockError,
        });
        return;
      }
      if (method === "GET" && pathname === "/api/project/game-save") {
        if (!config.profilePath) throw new Error("Project profile is not configured. Start with --profile <project.json>.");
        const path = savePathFor(config.profilePath);
        if (within(config.storeDirectory, path)) throw new Error("Game save must not be stored inside the content store.");
        if (!existsSync(path)) {
          json(response, 200, { ok: true, exists: false, document: null, path });
          return;
        }
        json(response, 200, { ok: true, exists: true, document: strictFile(path), path });
        return;
      }
      if (method === "GET" && pathname === "/api/project/scene") {
        if (!config.profilePath) throw new Error("Project profile is not configured. Start with --profile <project.json>.");
        const path = scenePathFor(config.profilePath);
        if (within(config.storeDirectory, path)) throw new Error("Scene file must not be stored inside the content store.");
        if (!existsSync(path)) {
          json(response, 200, { ok: true, exists: false, scene: null, path });
          return;
        }
        const scene = strictFile(path);
        const problem = sceneError(scene);
        if (problem) throw new Error(problem);
        json(response, 200, { ok: true, exists: true, scene, path });
        return;
      }
      if (method === "GET" && pathname === "/api/project/leases") {
        const leases = await listCompositionLeases(config.storeDirectory);
        json(response, 200, {
          ok: true,
          sessions: [...sessions.values()].map((item) => ({
            sessionId: item.sessionId,
            totalBytes: item.totalBytes,
            modules: item.modules.length,
            trust: item.trust,
            releaseState: item.releaseState,
          })),
          leases,
        });
        return;
      }
      if (method === "GET" && pathname === "/api/project/session/artifact") {
        requireLoopback(request);
        const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
        const sessionId = requestUrl.searchParams.get("session") ?? "";
        const moduleId = requestUrl.searchParams.get("module") ?? "";
        const session = sessions.get(sessionId);
        if (!session) throw new Error("Stored session does not exist.");
        if (session.trust !== "authorized") {
          json(response, 403, { ok: false, error: "Stored bytes stay unread until trusted-development authorization." });
          return;
        }
        const module = session.modules.find((item) => item.moduleId === moduleId);
        if (!module) throw new Error("That module is not in this stored session.");
        const type = module.runtime === "wasm-core" ? "application/wasm" : "text/javascript; charset=utf-8";
        raw(response, module.bytes, type);
        return;
      }
      if (method === "GET" && pathname === "/api/project/session/resource") {
        requireLoopback(request);
        const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
        const sessionId = requestUrl.searchParams.get("session") ?? "";
        const moduleId = requestUrl.searchParams.get("module") ?? "";
        const path = requestUrl.searchParams.get("path") ?? "";
        const pathError = resourcePathError(path);
        if (pathError) throw new Error(pathError);
        const session = sessions.get(sessionId);
        if (!session) throw new Error("Stored session does not exist.");
        if (session.trust !== "authorized") {
          json(response, 403, { ok: false, error: "Stored bytes stay unread until trusted-development authorization." });
          return;
        }
        const module = session.modules.find((item) => item.moduleId === moduleId);
        if (!module) throw new Error("That module is not in this stored session.");
        const file = module.files.find((item) => item.path === path);
        if (!file) throw new Error("That resource is not in this module.");
        raw(response, file.bytes, "application/octet-stream");
        return;
      }
      if (method === "GET" && pathname === "/api/project/resolve") {
        const result = await resolveProjectLock(config.storeDirectory, projectProfile(config), projectLock(config));
        json(response, 200, {
          ok: true, profileId: result.lock.profileId,
          modules: result.modules.map((item) => ({ ...item.entry, verified: true })),
        });
        return;
      }
      if (method === "POST" && pathname === "/api/project/session/release") {
        requireLoopback(request);
        const body = await requestBody(request);
        if (typeof body.sessionId !== "string" || body.sessionId.length < 16) throw new Error("A stored session id is required.");
        const session = sessions.get(body.sessionId);
        if (!session) {
          json(response, 200, { ok: true, released: false, state: "absent" });
          return;
        }
        try {
          const released = await releaseSession(body.sessionId);
          json(response, 200, { ok: true, released: released.released, state: released.state });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          json(response, 409, { ok: false, error: message, state: "release-failed" });
        }
        return;
      }
      if (method === "POST" && pathname === "/api/desktop/bind") {
        requireLoopback(request);
        const header = request.headers["x-cgp-desktop-token"];
        const expected = process.env.CGP_DESKTOP_TOKEN;
        if (!expected || typeof header !== "string" || header !== expected) {
          json(response, 403, { ok: false, error: "Desktop bind refused." });
          return;
        }
        const body = await requestBody(request);
        if (typeof body.profilePath !== "string" || typeof body.lockPath !== "string") throw new Error("Desktop bind needs a profile and a lock path.");
        rebind({
          storeDirectory: typeof body.storeDirectory === "string" ? body.storeDirectory : undefined,
          stagingDirectory: typeof body.stagingDirectory === "string" ? body.stagingDirectory : undefined,
          profilePath: body.profilePath,
          lockPath: body.lockPath,
        });
        json(response, 200, { ok: true, profilePath: config.profilePath ?? null, openSessions: sessions.size });
        return;
      }
      if (method === "POST") {
        requireLocalSameOrigin(request);
        const body = await requestBody(request, pathname === "/api/project/scene" || pathname === "/api/project/export" ? 1024 * 1024 : BODY_LIMIT);
        if (pathname === "/api/providers/session") {
          json(response, 409, {
            ok: false,
            error: "A provider session is not a project composition. Lock the provider into the project, then open the project session.",
          });
          return;
        }
        if (pathname === "/api/project/composition") {
          if (!config.profilePath || !config.lockPath) throw new Error("Project profile and lockfile are required. Start with --profile and --lock.");
          const moduleId = body.moduleId;
          const version = body.version;
          if (typeof moduleId !== "string" || !isModuleId(moduleId) || typeof version !== "string" || version.length < 1 || version.length > 32) {
            throw new Error("Installed provider pin is invalid.");
          }
          const current = existsSync(config.profilePath) ? projectProfile(config).modules : [];
          let profileId = "org.cgp.studio-project";
          let name = "Studio Project";
          let description: string | undefined;
          if (existsSync(config.profilePath)) {
            const open = projectProfile(config);
            profileId = open.profileId;
            name = open.name;
            description = open.description;
          }
          const pins = await compositionPins(config.storeDirectory, moduleId, version, current);
          const profile = { profileId, name, ...(description ? { description } : {}), modules: pins };
          const checked = validateProfile(profile);
          if (!checked.ok) throw new Error("Project profile validation failed: " + checked.errors.map((item) => item.message).join("; "));
          const lock = await createProjectLock(config.storeDirectory, checked.profile);
          const profileExisted = existsSync(config.profilePath);
          const previousProfile = profileExisted ? readFileSync(config.profilePath, "utf8") : undefined;
          try {
            writeLock(config.profilePath, JSON.stringify(checked.profile, null, 2) + "\n", profileExisted ? "update" : "create");
            writeLock(config.lockPath, JSON.stringify(lock, null, 2) + "\n", existsSync(config.lockPath) ? "update" : "create");
          } catch (error) {
            if (previousProfile !== undefined) writeLock(config.profilePath, previousProfile, "update");
            else if (existsSync(config.profilePath)) {
              const info = lstatSync(config.profilePath);
              if (!info.isSymbolicLink() && info.isFile()) unlinkSync(config.profilePath);
            }
            throw error;
          }
          json(response, 200, {
            ok: true,
            profileId: lock.profileId,
            moduleCount: lock.modules.length,
            modules: lock.modules.map((item) => ({ moduleId: item.moduleId, version: item.version, packageTreeDigest: item.packageTreeDigest })),
          });
          return;
        }
        if (pathname === "/api/project/lock") {
          if (body.mode !== "create" && body.mode !== "update") throw new Error("Lockfile mode must be create or update.");
          if (!config.lockPath) throw new Error("Project lockfile path is not configured. Start with --lock <cgp.lock.json>.");
          const lock = await createProjectLock(config.storeDirectory, projectProfile(config));
          writeLock(config.lockPath, JSON.stringify(lock, null, 2) + "\n", body.mode);
          json(response, 200, { ok: true, mode: body.mode, profileId: lock.profileId, moduleCount: lock.modules.length, modules: lock.modules });
          return;
        }
        if (pathname === "/api/store/register") {
          if (!config.stagingDirectory) throw new Error("Staging root is not configured. Start with --staging <staging-root>.");
          if (typeof body.name !== "string" || !/^[A-Za-z0-9._-]{1,120}$/.test(body.name)) throw new Error("Valid staging directory name required.");
          const rootInfo = lstatSync(config.stagingDirectory);
          if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error("Staging root must be a real directory.");
          const stagedPath = join(config.stagingDirectory, body.name);
          const item = lstatSync(stagedPath);
          if (item.isSymbolicLink() || !item.isDirectory() || dirname(resolve(stagedPath)) !== resolve(config.stagingDirectory)) {
            throw new Error("Package must be a direct child directory of the configured staging root.");
          }
          const result = await registerStagedPackage(stagedPath, config.storeDirectory);
          json(response, 200, { ok: true, idempotent: result.idempotent, entry: result.entry });
          return;
        }
        if (pathname === "/api/project/profile") {
          if (!config.profilePath) throw new Error("Project profile is not configured. Start with --profile <project.json>.");
          const checked = validateProfile(body.profile);
          if (!checked.ok) throw new Error("Project profile validation failed: " + checked.errors.map((item) => item.message).join("; "));
          const mode = existsSync(config.profilePath) ? "update" : "create";
          writeLock(config.profilePath, JSON.stringify(checked.profile, null, 2) + "\n", mode);
          json(response, 200, { ok: true, mode, profile: checked.profile });
          return;
        }
        if (pathname === "/api/project/game-save") {
          if (!config.profilePath) throw new Error("Project profile is not configured. Start with --profile <project.json>.");
          const path = savePathFor(config.profilePath);
          if (within(config.storeDirectory, path)) throw new Error("Game save must not be stored inside the content store.");
          if (!isSaveDocument(body.document)) throw new Error("Game save must be a save document.");
          const mode = existsSync(path) ? "update" : "create";
          writeLock(path, JSON.stringify(body.document, null, 2) + "\n", mode);
          json(response, 200, { ok: true, mode, path });
          return;
        }
        if (pathname === "/api/project/scene") {
          if (!config.profilePath) throw new Error("Project profile is not configured. Start with --profile <project.json>.");
          const path = scenePathFor(config.profilePath);
          if (within(config.storeDirectory, path)) throw new Error("Scene file must not be stored inside the content store.");
          const problem = sceneError(body.scene);
          if (problem) throw new Error(problem);
          const mode = existsSync(path) ? "update" : "create";
          writeLock(path, JSON.stringify(body.scene, null, 2) + "\n", mode);
          json(response, 200, { ok: true, mode, path });
          return;
        }
        if (pathname === "/api/project/export") {
          if (!config.profilePath) throw new Error("Project profile is not configured. Start with --profile <project.json>.");
          const dir = exportDirFor(config.profilePath);
          if (within(config.storeDirectory, dir)) throw new Error("Export must not be written inside the content store.");
          if (existsSync(dir)) {
            const info = lstatSync(dir);
            if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Export path is not a real directory.");
            if (body.replaceOwned !== true) {
              json(response, 409, {
                ok: false,
                error: "Export destination already exists. Confirm replacement of the CMSP-owned export files. Files that are not part of the export stay.",
              });
              return;
            }
          }
          const problem = sceneError(body.scene);
          if (problem) throw new Error(problem);
          const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "Exported scene";
          const actions = Array.isArray(body.actions) ? body.actions.filter((item): item is string => typeof item === "string") : undefined;
          if (body.fromLock === true) {
            if (body.modules !== undefined) throw new Error("A locked export does not accept a caller module list.");
            if (!config.lockPath) throw new Error("Project lockfile path is not configured. Start with --lock <cgp.lock.json>.");
            const snapshot = await snapshotProjectLock(config.storeDirectory, projectProfile(config), projectLock(config), SNAPSHOT_LIMIT);
            const lockedModules = modulesFromProjectSnapshot(snapshot);
            await writeGameExport(dir, {
              name,
              modules: lockedModules,
              scene: body.scene as SceneDocument,
              documents: [
                { name: "project.json", bytes: new Uint8Array(readFileSync(config.profilePath)) },
                { name: "cgp.lock.json", bytes: new Uint8Array(readFileSync(config.lockPath)) },
              ],
              ...(actions && actions.length > 0 ? { actions } : {}),
            }, { replaceOwned: body.replaceOwned === true });
            json(response, 200, { ok: true, path: dir, entry: "player.mjs" });
            return;
          }
          if (!Array.isArray(body.modules)) throw new Error("Export modules are missing.");
          const modules = [];
          for (const item of body.modules) {
            const row = item as { moduleId?: unknown; version?: unknown; fromStore?: unknown; role?: unknown };
            if (!row || typeof row.moduleId !== "string" || !isModuleId(row.moduleId) || typeof row.version !== "string" || row.version.length < 1 || row.version.length > 32) {
              throw new Error("Export module pin is invalid.");
            }
            if (row.role === "platform") {
              if (row.fromStore === true) throw new Error("A platform runtime is named by id and version.");
              if (row.moduleId !== "org.cgp.runtime-shell" || row.version !== "1.0.0") {
                throw new Error("Export platform module is not the public runtime shell.");
              }
              modules.push({ moduleId: row.moduleId, version: row.version, role: "platform" as const });
              continue;
            }
            if (row.fromStore !== true) {
              modules.push({ moduleId: row.moduleId, version: row.version });
              continue;
            }
            const resolved = await resolveLocalPackage(config.storeDirectory, row.moduleId, row.version);
            if (!resolved) throw new Error("Export module is not a verified installed package.");
            const manifestParsed = parseStrictJson(new Uint8Array(readFileSync(join(resolved.objectDirectory, "manifest.json"))), "manifest.json");
            if (!manifestParsed.ok) throw new Error(manifestParsed.error);
            const record = manifestDiscoveryRecord(manifestParsed.value);
            if (!record || record.manifest.moduleId !== row.moduleId || record.manifest.version !== row.version) {
              throw new Error("Export module manifest does not match the store.");
            }
            const artifact = join(resolved.objectDirectory, "module.mjs");
            const info = lstatSync(artifact);
            if (info.isSymbolicLink() || !info.isFile() || info.size < 1 || info.size > 2 * 1024 * 1024) {
              throw new Error("Export module artifact is not a regular file.");
            }
            const source = new Uint8Array(readFileSync(artifact));
            if (computeArtifactDigest(source) !== resolved.entry.artifactDigest) {
              throw new Error("Export artifact digest does not match the verified package.");
            }
            const manifest = new Uint8Array(readFileSync(join(resolved.objectDirectory, "manifest.json")));
            const fileName = row.moduleId + ".mjs";
            const manifestName = row.moduleId + ".manifest.json";
            modules.push({ moduleId: row.moduleId, version: row.version, fileName, source, manifest, manifestName });
          }
          await writeGameExport(dir, {
            name,
            modules,
            scene: body.scene as SceneDocument,
            ...(actions && actions.length > 0 ? { actions } : {}),
          }, { replaceOwned: body.replaceOwned === true });
          json(response, 200, { ok: true, path: dir, entry: "player.mjs" });
          return;
        }
        if (pathname === "/api/project/session/authorize") {
          if (typeof body.sessionId !== "string" || body.sessionId.length < 16) throw new Error("A stored session id is required.");
          if (body.trust !== "trusted-development") throw new Error("Stored code runs only after trust is trusted-development. This is not a sandbox.");
          const session = sessions.get(body.sessionId);
          if (!session) throw new Error("Stored session does not exist.");
          session.trust = "authorized";
          json(response, 200, { ok: true, trust: session.trust });
          return;
        }
        if (pathname === "/api/project/session") {
          if (sessions.size >= SESSION_CAP) throw new Error("Release a stored session before opening another. This console keeps at most " + SESSION_CAP + ".");
          const snapshot = await snapshotProjectLock(config.storeDirectory, projectProfile(config), projectLock(config), SNAPSHOT_LIMIT);
          if (snapshot.modules.length === 0) throw new Error("A stored launch needs at least one locked module.");
          const lease = await acquireCompositionLease(config.storeDirectory, snapshot.modules.map((item) => item.entry.packageTreeDigest));
          const sessionId = randomUUID();
          const session: LiveSession = {
            sessionId,
            leaseId: lease.leaseId,
            token: lease.token,
            totalBytes: snapshot.totalBytes,
            trust: "pending",
            releaseState: "idle",
            modules: snapshot.modules.map((item) => ({
              moduleId: item.entry.moduleId,
              version: item.entry.version,
              runtime: item.entry.runtime,
              artifactDigest: item.entry.artifactDigest,
              manifest: item.manifest,
              bytes: item.artifactBytes,
              files: item.files.map((file) => ({ path: file.path, bytes: file.bytes })),
            })),
          };
          sessions.set(sessionId, session);
          json(response, 200, {
            ok: true,
            sessionId,
            trust: session.trust,
            totalBytes: session.totalBytes,
            byteLimit: SNAPSHOT_LIMIT,
            modules: session.modules.map((item) => ({
              moduleId: item.moduleId,
              version: item.version,
              runtime: item.runtime,
              artifactDigest: item.artifactDigest,
              byteLength: item.bytes.byteLength,
              manifest: item.manifest,
            })),
            resources: session.modules.flatMap((item) => item.files.map((file) => ({ moduleId: item.moduleId, path: file.path }))),
          });
          return;
        }
      }
      json(response, pathname.startsWith("/api/") ? 404 : 405, { ok: false, error: "Unknown API endpoint or method." });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes("Cross-origin") || message.includes("same-origin") || message.includes("loopback") ? 403 :
        message.includes("already exists") ? 409 : message.includes("not configured") ? 409 : 400;
      json(response, status, { ok: false, error: message });
    }
  };
  return Object.assign(handler, {
    rebind,
    sessionCount(): number { return sessions.size; },
    async drainSessions(): Promise<void> {
      for (const sessionId of [...sessions.keys()]) {
        try { await releaseSession(sessionId); } catch { /* keep going; the process is closing */ }
      }
    },
  });
}
