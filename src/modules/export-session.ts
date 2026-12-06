/**
 * Runs an exported composition for a list of actions.
 * File-backed modules are loaded from the verified inspection bytes.
 * They are not substituted from the bundled source registry.
 * The runtime shell is the public slot owner and is not a game.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { IN_PROCESS_POLICY } from "../foundations/backend.ts";
import { callService } from "../foundations/dispatch.ts";
import { compose, type ModuleImplementation, type ModulePackage } from "../foundations/host.ts";
import { validatePackagePaths } from "../packages/package-format.ts";
import { removeOwnedTree } from "../packages/owned-tree.ts";
import type { PackageResourceView } from "../packages/project-activation.ts";
import { inspectExport, type ExportModuleRecord, type InspectedExport } from "./export-gate.ts";
import { packagesFor } from "./registry.ts";

type ExportModule = ExportModuleRecord;

export async function runExportSession(root: string, actions?: readonly string[]): Promise<string> {
  const inspected = inspectExport(root);
  const planned = actions ?? inspected.actions ?? ["step"];
  const packages = await loadExportPackages(inspected);
  const steps: string[] = [];
  const composition = await compose(packages.packages, { policy: IN_PROCESS_POLICY, profileName: inspected.name });
  try {
    const seeded = await callService(composition, "runtime.seed", { scene: inspected.scene });
    if (!seeded.ok) throw new Error(seeded.reason ?? "Export seed failed.");
    for (const action of planned) {
      if (action === "quit") {
        steps.push("quit");
        break;
      }
      if (action === "restart") {
        const again = await callService(composition, "runtime.seed", { scene: inspected.scene });
        if (!again.ok) throw new Error(again.reason ?? "Export restart failed.");
        steps.push("restart");
        continue;
      }
      const acted = await callService(composition, "runtime.act", { action });
      if (!acted.ok) throw new Error(acted.reason ?? "Export action failed: " + action);
      steps.push(statusDetail(await callService(composition, "runtime.status", {})));
    }
  } finally {
    await composition.shutdown();
    packages.close();
  }
  const ids = packages.packages.map((item) => {
    const manifest = item.manifest as { moduleId?: string };
    return typeof manifest.moduleId === "string" ? manifest.moduleId : "";
  });
  return JSON.stringify({ name: inspected.name, detail: steps.at(-1) ?? "", modules: ids, steps });
}

type PlannedModule = {
  record: ExportModule;
  manifest?: unknown;
  bytes?: Uint8Array;
  fileName?: string;
};

/** Validates every module from the inspected bytes. It does not import package code. */
export function planExportModules(inspected: InspectedExport): PlannedModule[] {
  const files = inspected.modules.filter((item) => typeof item.file === "string");
  if (files.length === 0) return inspected.modules.map((record) => ({ record }));
  return inspected.modules.map((record) => {
    if (record.role === "platform" && typeof record.file !== "string") return { record };
    if (typeof record.file !== "string") throw new Error("Export module has no package bytes: " + (record.moduleId ?? ""));
    const bytes = bytesOf(inspected, record.file);
    if (typeof record.artifactDigest === "string") {
      const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
      if (digest !== record.artifactDigest) throw new Error("Export artifact digest does not match the verified package.");
    }
    if (typeof record.manifest !== "string") {
      throw new Error("Export module did not include a manifest. Package executables do not embed one.");
    }
    const manifest = JSON.parse(Buffer.from(bytesOf(inspected, record.manifest)).toString("utf8")) as { moduleId?: string; version?: string };
    if (manifest.moduleId !== record.moduleId || manifest.version !== record.version) {
      throw new Error("Export module file identity does not match the export record.");
    }
    return { record, manifest, bytes, fileName: record.file };
  });
}

export type LoadedExportPackages = {
  packages: ModulePackage[];
  close(): void;
};

export async function loadExportPackages(inspected: InspectedExport): Promise<LoadedExportPackages> {
  const planned = planExportModules(inspected);
  assertStillSealed(inspected);
  if (planned.every((item) => item.bytes === undefined)) {
    return { packages: packagesFor(planned.map((item) => item.record.moduleId ?? "")), close() {} };
  }
  const directory = mkdtempSync(join(tmpdir(), "cgp-export-snap-"));
  const closers: (() => void)[] = [];
  let failure: unknown;
  const closeResources = (): void => {
    for (const close of closers.splice(0)) {
      try { close(); } catch { /* a closed view must not replace the primary error */ }
    }
  };
  try {
    const loaded: ModulePackage[] = [];
    for (const item of planned) {
      if (item.bytes === undefined) {
        loaded.push(platformPackage(item.record));
        continue;
      }
      const fileName = item.fileName ?? "";
      const full = join(directory, fileName.replaceAll("/", "_"));
      writeFileSync(full, item.bytes);
      const imported = await import(pathToFileURL(full).href) as { implementation?: ModuleImplementation };
      if (!imported.implementation) throw new Error("Export module file did not export an implementation.");
      if (!item.manifest) throw new Error("Export module did not include a manifest. Package executables do not embed one.");
      bindResources(inspected, item.record, imported.implementation, closers);
      loaded.push({ manifest: item.manifest, implementation: imported.implementation });
    }
    return {
      packages: loaded,
      close() { closeResources(); },
    };
  } catch (error) {
    failure = error;
    closeResources();
    throw error;
  } finally {
    try {
      removeOwnedTree(directory);
    } catch (cleanup) {
      if (!failure) {
        closeResources();
        throw cleanup;
      }
    }
  }
}

function bindResources(
  inspected: InspectedExport,
  record: ExportModule,
  implementation: ModuleImplementation,
  closers: (() => void)[],
): void {
  const opener = (implementation as ModuleImplementation & {
    openResources?: (resources: PackageResourceView) => void | Promise<void>;
  }).openResources;
  if (typeof opener !== "function") return;
  const files = inspected.resources.filter((item) => item.moduleId === record.moduleId);
  if (files.length === 0) return;
  const retained = new Map<string, Uint8Array>();
  for (const item of files) {
    const bytes = inspected.files.get(item.file);
    if (!bytes) throw new Error("Export resource is not in the integrity record: " + item.file);
    retained.set(item.path, bytes);
  }
  const listed = Object.freeze([...retained.keys()]);
  let open = true;
  const view: PackageResourceView = Object.freeze({
    packageTreeDigest: typeof record.artifactDigest === "string" ? record.artifactDigest : "export",
    read(path: string): Uint8Array {
      if (!open) throw new Error("Package resources are closed.");
      if (validatePackagePaths([path]).length > 0) throw new Error("Package resource path is not an exact package path.");
      const bytes = retained.get(path);
      if (!bytes) throw new Error("Package resource is not in this snapshot.");
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy;
    },
    list(): readonly string[] {
      if (!open) throw new Error("Package resources are closed.");
      return listed;
    },
  });
  closers.push(() => {
    open = false;
    retained.clear();
  });
  const opened = opener.call(implementation, view);
  if (opened && typeof (opened as Promise<void>).then === "function") {
    throw new Error("Export resource binding must finish before the module is composed.");
  }
}

function platformPackage(item: ExportModule): ModulePackage {
  const id = item.moduleId ?? "";
  const packages = packagesFor([id]);
  if (packages.length !== 1) throw new Error("Export platform module is not an explicit runtime package: " + id);
  const found = packages[0];
  if (!found) throw new Error("Export platform module is missing.");
  const manifest = found.manifest as { moduleId?: string; version?: string };
  if (manifest.moduleId !== id || manifest.version !== item.version) {
    throw new Error("Export platform module version does not match the runtime package.");
  }
  return found;
}

function bytesOf(inspected: InspectedExport, name: string): Uint8Array {
  const bytes = inspected.files.get(name);
  if (!bytes) throw new Error("Export module file is not in the integrity record: " + name);
  return bytes;
}

function assertStillSealed(inspected: InspectedExport): void {
  for (const [name, bytes] of inspected.files) {
    const full = resolve(inspected.root, name);
    assertInside(inspected.root, full);
    let info;
    try {
      info = lstatSync(full);
    } catch {
      throw new Error("Export changed after inspection and was not imported.");
    }
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("Export changed after inspection and was not imported.");
    const now = readFileSync(full);
    if (Buffer.compare(now, Buffer.from(bytes)) !== 0) throw new Error("Export changed after inspection and was not imported.");
  }
}

function assertInside(root: string, full: string): void {
  const rel = relative(root, full);
  if (rel.startsWith("..") || rel.includes("\0") || rel === "") throw new Error("Export module file escapes the export.");
}

function statusDetail(status: { ok: boolean; output?: unknown; reason?: string }): string {
  if (!status.ok) throw new Error(status.reason ?? "Export status failed.");
  const output = status.output;
  if (output && typeof output === "object" && "detail" in output) return String((output as { detail?: unknown }).detail ?? "");
  return "";
}
