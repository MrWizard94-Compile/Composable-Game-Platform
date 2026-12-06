/**
 * Standalone play session. Inspection does not import package code.
 * Authorize is the explicit trusted-in-process step. It is not a sandbox.
 * The window drives the clock. This module does not tick itself.
 */
import { callService } from "../foundations/dispatch.ts";
import { IN_PROCESS_POLICY } from "../foundations/backend.ts";
import { compose, type CompositionResult } from "../foundations/host.ts";
import { captureSave, restoreSave } from "../foundations/save.ts";
import { inspectExport, type InspectedExport } from "./export-gate.ts";
import { loadExportPackages } from "./export-session.ts";

export type PlayerSummary = {
  ok: true;
  name: string;
  imported: boolean;
  policy: "trusted-in-process";
  note: string;
  scene: string;
  modules: { moduleId: string; version: string; role?: string }[];
};

const NOTE = "Trusted in-process JavaScript. This is not a sandbox.";

export type PlayerSession = {
  summary(): PlayerSummary;
  authorize(): Promise<PlayerSummary>;
  act(action: string): Promise<{ detail: string; phase: string }>;
  frame(): Promise<unknown>;
  status(): Promise<{ detail: string; phase: string }>;
  tone(cue: string): Promise<unknown>;
  bindings(): Promise<unknown>;
  clock(): Promise<{ mode: string; hz: number }>;
  restart(): Promise<void>;
  save(): Promise<{ ok: boolean; note: string; document?: unknown }>;
  restore(document: unknown): Promise<{ ok: boolean; note: string }>;
  shutdown(): Promise<void>;
};

export function createPlayerSession(root: string): PlayerSession {
  const inspected = inspectExport(root);
  assertPackaged(inspected);
  let composition: CompositionResult | undefined;
  let imported = false;
  const summary = (): PlayerSummary => ({
    ok: true,
    name: inspected.name,
    imported,
    policy: inspected.policy,
    note: NOTE,
    scene: inspected.scene.name,
    modules: inspected.modules.map((item) => ({
      moduleId: item.moduleId ?? "",
      version: item.version ?? "",
      ...(item.role ? { role: item.role } : {}),
    })),
  });
  return {
    summary,
    async authorize() {
      if (imported) return summary();
      const packages = await loadExportPackages(inspected);
      composition = await compose(packages, { policy: IN_PROCESS_POLICY, profileName: inspected.name });
      imported = true;
      const seeded = await callService(composition, "runtime.seed", { scene: inspected.scene });
      if (!seeded.ok) throw new Error(seeded.reason ?? "Export seed failed.");
      return summary();
    },
    async act(action) {
      const live = required(composition);
      if (!/^[a-z][a-z0-9-]{0,24}$/.test(action)) throw new Error("Player action is invalid.");
      const acted = await callService(live, "runtime.act", { action });
      if (!acted.ok) throw new Error(acted.reason ?? "Export action failed.");
      return readStatus(await callService(live, "runtime.status", {}));
    },
    async frame() {
      const report = await callService(required(composition), "runtime.frame", {});
      if (!report.ok) throw new Error(report.reason ?? "Export frame failed.");
      return report.output ?? null;
    },
    async status() {
      return readStatus(await callService(required(composition), "runtime.status", {}));
    },
    async tone(cue) {
      const report = await callService(required(composition), "runtime.tone", { cue });
      if (!report.ok) return { absent: true, reason: report.reason ?? "No tone module is connected." };
      return report.output ?? { absent: true };
    },
    async bindings() {
      const report = await callService(required(composition), "runtime.bindings", {});
      if (!report.ok) return { actions: [], keys: {}, devices: [] };
      return report.output ?? { actions: [], keys: {}, devices: [] };
    },
    async clock() {
      const report = await callService(required(composition), "runtime.clock", {});
      const output = report.ok ? report.output : undefined;
      const row = output && typeof output === "object" ? output as { mode?: unknown; hz?: unknown } : {};
      if (row.mode !== "fixed") return { mode: "manual", hz: 0 };
      const hz = typeof row.hz === "number" && row.hz >= 1 && row.hz <= 60 ? row.hz : 8;
      return { mode: "fixed", hz };
    },
    async restart() {
      const seeded = await callService(required(composition), "runtime.seed", { scene: inspected.scene });
      if (!seeded.ok) throw new Error(seeded.reason ?? "Export restart failed.");
    },
    async save() {
      const captured = await captureSave(required(composition));
      if (!captured.ok) return { ok: false, note: captured.notices.map((item) => item.message).join(" ") || "Save was refused." };
      if (captured.document.slices.length === 0) return { ok: false, note: "This composition did not declare a save." };
      return { ok: true, note: "Save is held by the player.", document: captured.document };
    },
    async restore(document) {
      const restored = await restoreSave(required(composition), document);
      if (!restored.ok) return { ok: false, note: restored.notices.map((item) => item.message).join(" ") || "Restore was refused." };
      return { ok: true, note: "Restored " + restored.applied.length + " module slice(s)." };
    },
    async shutdown() {
      if (composition?.runtimeActive && !composition.quiesced) await composition.shutdown();
      composition = undefined;
    },
  };
}

function assertPackaged(inspected: InspectedExport): void {
  for (const item of inspected.modules) {
    if (item.role === "platform" && !item.file) {
      if (item.moduleId !== "org.cgp.runtime-shell") {
        throw new Error("The player will not substitute a bundled package for " + (item.moduleId ?? "a module") + ".");
      }
      continue;
    }
    if (!item.file) throw new Error("The player will not substitute a bundled implementation for " + (item.moduleId ?? "a module") + ".");
  }
}

function required(composition: CompositionResult | undefined): CompositionResult {
  if (!composition) throw new Error("Authorize the export before it can run.");
  return composition;
}

function readStatus(status: { ok: boolean; output?: unknown; reason?: string }): { detail: string; phase: string } {
  if (!status.ok) throw new Error(status.reason ?? "Export status failed.");
  const output = status.output;
  if (!output || typeof output !== "object") return { detail: "", phase: "" };
  const row = output as { detail?: unknown; phase?: unknown };
  return {
    detail: typeof row.detail === "string" ? row.detail : "",
    phase: typeof row.phase === "string" ? row.phase : "",
  };
}
