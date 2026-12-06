/**
 * Runs an exported composition for a list of actions.
 * File-backed modules are loaded from the export directory.
 * They are not substituted from the bundled source registry.
 * The runtime shell is the public slot owner and is not a game.
 */
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { IN_PROCESS_POLICY } from "../foundations/backend.ts";
import { callService } from "../foundations/dispatch.ts";
import { compose, type ModuleImplementation, type ModulePackage } from "../foundations/host.ts";
import { packagesFor } from "./registry.ts";
import { sceneError, type SceneDocument } from "./scene.ts";

type ExportModule = { moduleId?: string; version?: string; file?: string; manifest?: string; role?: string };

export async function runExportSession(root: string, actions?: readonly string[]): Promise<string> {
  const directory = resolve(root);
  const spec = JSON.parse(readFileSync(resolve(directory, "cgp-export.json"), "utf8")) as {
    name?: string;
    modules?: ExportModule[];
    actions?: unknown;
    interactive?: boolean;
  };
  const scene = JSON.parse(readFileSync(resolve(directory, "scene.json"), "utf8")) as SceneDocument;
  const problem = sceneError(scene);
  if (problem) throw new Error(problem);
  const modules = Array.isArray(spec.modules) ? spec.modules : [];
  const planned = actions ?? recordedActions(spec.actions);
  const packages = await loadPackages(directory, modules);
  const steps: string[] = [];
  const composition = await compose(packages, { policy: IN_PROCESS_POLICY, profileName: spec.name ?? "export" });
  try {
    const seeded = await callService(composition, "runtime.seed", { scene });
    if (!seeded.ok) throw new Error(seeded.reason ?? "Export seed failed.");
    for (const action of planned) {
      if (action === "quit") {
        steps.push("quit");
        break;
      }
      if (action === "restart") {
        const again = await callService(composition, "runtime.seed", { scene });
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
  }
  const ids = packages.map((item) => {
    const manifest = item.manifest as { moduleId?: string };
    return typeof manifest.moduleId === "string" ? manifest.moduleId : "";
  });
  return JSON.stringify({ name: spec.name ?? "export", detail: steps.at(-1) ?? "", modules: ids, steps });
}

function recordedActions(value: unknown): string[] {
  if (Array.isArray(value) && value.length > 0 && value.length <= 16 && value.every((item) => typeof item === "string" && /^[a-z][a-z0-9-]{0,24}$/.test(item))) {
    return value;
  }
  return ["step"];
}

async function loadPackages(root: string, modules: ExportModule[]): Promise<ModulePackage[]> {
  const files = modules.filter((item) => typeof item.file === "string");
  if (files.length === 0) {
    return packagesFor(modules.map((item) => item.moduleId ?? ""));
  }
  const loaded: ModulePackage[] = [];
  for (const item of modules) {
    if (item.role === "platform" && typeof item.file !== "string") {
      const id = item.moduleId ?? "";
      const packages = packagesFor([id]);
      if (packages.length !== 1) throw new Error("Export platform module is not an explicit runtime package: " + id);
      const found = packages[0];
      if (!found) throw new Error("Export platform module is missing.");
      const manifest = found.manifest as { moduleId?: string; version?: string };
      if (manifest.moduleId !== id || manifest.version !== item.version) {
        throw new Error("Export platform module version does not match the runtime package.");
      }
      loaded.push(found);
      continue;
    }
    if (typeof item.file !== "string") throw new Error("Export module has no package bytes: " + (item.moduleId ?? ""));
    loaded.push(await loadFileModule(root, item));
  }
  return loaded;
}

async function loadFileModule(root: string, item: ExportModule): Promise<ModulePackage> {
  const full = resolve(root, item.file ?? "");
  assertInside(root, full);
  const imported = await import(pathToFileURL(full).href) as { manifest?: unknown; implementation?: ModuleImplementation };
  if (!imported.implementation) throw new Error("Export module file did not export an implementation.");
  const manifest = readExportManifest(root, item, imported.manifest);
  const identity = manifest as { moduleId?: string; version?: string };
  if (identity.moduleId !== item.moduleId || identity.version !== item.version) {
    throw new Error("Export module file identity does not match the export record.");
  }
  return { manifest, implementation: imported.implementation };
}

function readExportManifest(root: string, item: ExportModule, embedded: unknown): unknown {
  if (typeof item.manifest !== "string") {
    if (!embedded) throw new Error("Export module did not include a manifest. Package executables do not embed one.");
    return embedded;
  }
  const full = resolve(root, item.manifest);
  assertInside(root, full);
  const parsed = JSON.parse(readFileSync(full, "utf8")) as { moduleId?: string; version?: string };
  if (embedded && typeof embedded === "object") {
    const other = embedded as { moduleId?: string; version?: string };
    if (other.moduleId !== parsed.moduleId || other.version !== parsed.version) {
      throw new Error("Export executable manifest does not match the package manifest.");
    }
  }
  return parsed;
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
