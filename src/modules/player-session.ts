/**
 * Standalone play session. Inspection does not import package code.
 * Authorize is the explicit trusted-in-process step. It is not a sandbox.
 * The window drives the clock. This module does not tick itself.
 */
import { randomBytes } from "node:crypto";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { callService } from "../foundations/dispatch.ts";
import { IN_PROCESS_POLICY } from "../foundations/backend.ts";
import { compose, type CompositionResult } from "../foundations/host.ts";
import { captureSave, restoreSave } from "../foundations/save.ts";
import { inspectExport, type InspectedExport } from "./export-gate.ts";
import { loadExportPackages } from "./export-session.ts";

export type PlayerOutcome = "success" | "failure" | "continue";

export type PlayerSummary = {
  ok: true;
  name: string;
  imported: boolean;
  policy: "trusted-in-process";
  note: string;
  scene: string;
  modules: { moduleId: string; version: string; role?: string }[];
};

export type PlayerStatus = {
  detail: string;
  phase: string;
  outcome?: PlayerOutcome;
  cue?: string;
};

const NOTE = "Trusted in-process JavaScript. This is not a sandbox.";

export type PlayerSession = {
  summary(): PlayerSummary;
  authorize(): Promise<PlayerSummary>;
  act(action: string): Promise<PlayerStatus>;
  frame(): Promise<unknown>;
  status(): Promise<PlayerStatus>;
  tone(cue: string): Promise<unknown>;
  bindings(): Promise<unknown>;
  clock(): Promise<{ mode: string; hz: number }>;
  restart(): Promise<void>;
  save(): Promise<{ ok: boolean; note: string; document?: unknown }>;
  restore(document: unknown): Promise<{ ok: boolean; note: string }>;
  shutdown(): Promise<void>;
};

type Phase = "inspected" | "authorizing" | "live" | "failed" | "down";

export function createPlayerSession(root: string): PlayerSession {
  const inspected = inspectExport(root);
  assertPackaged(inspected);
  let composition: CompositionResult | undefined;
  let imported = false;
  let phase: Phase = "inspected";
  let flight: Promise<PlayerSummary> | undefined;
  let shutdownFlight: Promise<void> | undefined;
  let closeResources = (): void => {};
  let waiting = 0;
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
  const perform = async (action: string): Promise<PlayerStatus> => {
    const live = required(composition);
    const acted = await callService(live, "runtime.act", { action });
    if (!acted.ok) throw new Error(acted.reason ?? "Export action failed.");
    const status = readStatus(await callService(live, "runtime.status", {}));
    const fromAct = acted.output && typeof acted.output === "object" ? acted.output as { cue?: unknown; outcome?: unknown } : {};
    return {
      ...status,
      cue: typeof fromAct.cue === "string" ? fromAct.cue : status.cue,
      outcome: readOutcome(fromAct.outcome) ?? status.outcome,
    };
  };
  return {
    summary,
    authorize() {
      if (phase === "live") return Promise.resolve(summary());
      if (phase === "down") return Promise.reject(new Error("The player has shut down."));
      if (flight) return flight;
      phase = "authorizing";
      flight = runAuthorize();
      return flight;
    },
    async act(action) {
      if (!/^[a-z][a-z0-9-]{0,24}$/.test(action)) throw new Error("Player action is invalid.");
      if (waiting > 0) throw new Error("The player is still stepping.");
      waiting += 1;
      try {
        return await perform(action);
      } finally {
        waiting -= 1;
      }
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
      const live = required(composition);
      if (!document || typeof document !== "object") return { ok: false, note: "Save document is invalid." };
      const row = document as { fingerprint?: unknown; profileName?: unknown };
      if (row.fingerprint !== live.fingerprint || row.profileName !== live.profileName) {
        return { ok: false, note: "Save does not belong to this export." };
      }
      const restored = await restoreSave(live, document);
      if (!restored.ok) return { ok: false, note: restored.notices.map((item) => item.message).join(" ") || "Restore was refused." };
      return { ok: true, note: "Restored " + restored.applied.length + " module slice(s)." };
    },
    shutdown() {
      if (shutdownFlight) return shutdownFlight;
      shutdownFlight = (async () => {
        const live = composition;
        composition = undefined;
        imported = false;
        const release = closeResources;
        closeResources = () => {};
        release();
        if (live?.runtimeActive && !live.quiesced) {
          const report = await live.shutdown();
          if (report.diagnostics.some((item) => item.severity === "error")) {
            phase = "failed";
            throw new Error(report.diagnostics.map((item) => item.message).join(" ") || "Export shutdown failed.");
          }
        }
        phase = "down";
      })();
      return shutdownFlight;
    },
  };

  async function runAuthorize(): Promise<PlayerSummary> {
    let started: CompositionResult | undefined;
    try {
      const loaded = await loadExportPackages(inspected);
      closeResources = loaded.close;
      started = await compose(loaded.packages, { policy: IN_PROCESS_POLICY, profileName: inspected.name });
      const seeded = await callService(started, "runtime.seed", { scene: inspected.scene });
      if (!seeded.ok) throw new Error(seeded.reason ?? "Export seed failed.");
      composition = started;
      imported = true;
      phase = "live";
      return summary();
    } catch (error) {
      imported = false;
      composition = undefined;
      phase = "failed";
      const release = closeResources;
      closeResources = () => {};
      release();
      if (started?.runtimeActive && !started.quiesced) await started.shutdown().catch(() => undefined);
      throw error;
    } finally {
      flight = undefined;
    }
  }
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

function readOutcome(value: unknown): PlayerOutcome | undefined {
  if (value === "success" || value === "failure" || value === "continue") return value;
  return undefined;
}

function readStatus(status: { ok: boolean; output?: unknown; reason?: string }): PlayerStatus {
  if (!status.ok) throw new Error(status.reason ?? "Export status failed.");
  const output = status.output;
  if (!output || typeof output !== "object") return { detail: "", phase: "" };
  const row = output as { detail?: unknown; phase?: unknown; outcome?: unknown; cue?: unknown };
  const outcome = readOutcome(row.outcome);
  return {
    detail: typeof row.detail === "string" ? row.detail : "",
    phase: typeof row.phase === "string" ? row.phase : "",
    ...(outcome ? { outcome } : {}),
    ...(typeof row.cue === "string" ? { cue: row.cue } : {}),
  };
}

/** Replaces a save file only after the temporary file is written. A failed write leaves the previous file. */
export function publishPlayerSave(path: string, text: string): void {
  const temporary = path + "." + randomBytes(4).toString("hex") + ".tmp";
  writeFileSync(temporary, text);
  try {
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* the rename error is the one to report */ }
    throw error;
  }
}
