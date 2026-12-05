/**
 * Standalone scene player. esbuild bundles this file into an export folder.
 * It reads the sibling export documents and does not open the authoring workspace.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IN_PROCESS_POLICY } from "../foundations/backend.ts";
import { callService } from "../foundations/dispatch.ts";
import { compose } from "../foundations/host.ts";
import { packagesFor } from "./registry.ts";

const root = dirname(fileURLToPath(import.meta.url));
const spec = JSON.parse(readFileSync(join(root, "cgp-export.json"), "utf8")) as {
  name?: string;
  modules?: { moduleId: string }[];
};
const scene = JSON.parse(readFileSync(join(root, "scene.json"), "utf8"));
const ids = Array.isArray(spec.modules) ? spec.modules.map((item) => item.moduleId) : [];
const composition = await compose(packagesFor(ids), { policy: IN_PROCESS_POLICY, profileName: spec.name ?? "export" });
const seeded = await callService(composition, "runtime.seed", { scene });
if (!seeded.ok) throw new Error(seeded.reason ?? "Export seed failed.");
const acted = await callService(composition, "runtime.act", { action: "step" });
if (!acted.ok) throw new Error(acted.reason ?? "Export step failed.");
const status = await callService(composition, "runtime.status", {});
const detail = status.ok && status.output && typeof status.output === "object" && "detail" in status.output
  ? String((status.output as { detail?: unknown }).detail ?? "")
  : "";
await composition.shutdown();
console.log(JSON.stringify({ name: spec.name ?? "export", detail, modules: ids.length }));
