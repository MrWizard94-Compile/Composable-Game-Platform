import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { callService, captureSave, restoreSave, type CompositionResult, type SaveSlice, type CaptureReport } from "../foundations/index.ts";
import { encodeAbiJson } from "../foundations/abi.ts";

const MAX_CASES = 32;
const MAX_PLAN_BYTES = 256 * 1024;

export type ReplacementTrialCase = {
  slotId: string;
  input: unknown;
  expected: unknown;
};
export type ReplacementTrialPlan = {
  cases: ReplacementTrialCase[];
  expectedFinalSlices: SaveSlice[];
};
export type TrialObservation = {
  ok: boolean;
  elapsedMs: number;
  outputDigest?: string;
  reason?: string;
};
export type ReplacementTrialReport = {
  status: "matched" | "baseline-invalid" | "candidate-mismatch" | "refused";
  planDigest: string;
  checkpointDigest: string;
  samples: { index: number; slotId: string; baseline: TrialObservation; candidate: TrialObservation }[];
  baselineFinalMatches: boolean;
  candidateFinalMatches: boolean;
  reason?: string;
};

function digest(json: string): string {
  return "sha256:" + createHash("sha256").update(json, "utf8").digest("hex");
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function boundedJson(value: unknown): string {
  const encoded = encodeAbiJson(value);
  if (!encoded.ok || Buffer.byteLength(encoded.json, "utf8") > MAX_PLAN_BYTES) {
    throw Error("Replacement trial requires bounded JSON.");
  }
  return encoded.json;
}

/** Snapshot the independent oracle and checkpoint before any asynchronous work. */
export function freezeTrial(planInput: unknown, checkpointInput: CaptureReport) {
  const json = boundedJson(planInput);
  const plan: unknown = JSON.parse(json);
  if (!record(plan) || !exact(plan, ["cases", "expectedFinalSlices"]) ||
      !Array.isArray(plan.cases) || plan.cases.length < 1 || plan.cases.length > MAX_CASES ||
      !Array.isArray(plan.expectedFinalSlices) || plan.expectedFinalSlices.length > 8 ||
      plan.cases.some(row => !record(row) || !exact(row, ["slotId", "input", "expected"]) ||
        typeof row.slotId !== "string" || row.slotId.length === 0) ||
      plan.expectedFinalSlices.some(row => !record(row) || !exact(row, ["moduleId", "version", "payload"]) ||
        typeof row.moduleId !== "string" || typeof row.version !== "string")) {
    throw Error("Replacement trial requires 1–32 service cases and explicit final save slices.");
  }
  const checkpointJson = boundedJson(checkpointInput);
  return {
    plan: plan as ReplacementTrialPlan,
    checkpoint: JSON.parse(checkpointJson) as CaptureReport,
    planDigest: digest(json),
    checkpointDigest: digest(checkpointJson),
  };
}
export type FrozenTrial = ReturnType<typeof freezeTrial>;

function sortedSlices(slices: readonly SaveSlice[]): SaveSlice[] {
  return [...slices].sort((a, b) => a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0);
}
function stateMatches(report: CaptureReport, expected: readonly SaveSlice[]): boolean {
  return report.ok && report.notices.length === 0 &&
    isDeepStrictEqual(sortedSlices(report.document.slices), sortedSlices(expected));
}
function provider(result: CompositionResult, slotId: string): string | undefined {
  const slot = result.slots.find(row => row.slotId === slotId);
  const providers = result.contributions.filter(row => row.slotId === slotId);
  return slot?.kind === "service" && slot.status === "ok" && providers.length === 1
    ? providers[0]?.moduleId : undefined;
}
async function observe(result: CompositionResult, row: ReplacementTrialCase): Promise<TrialObservation> {
  const start = performance.now();
  try {
    const reply = await callService(result, row.slotId, JSON.parse(JSON.stringify(row.input)));
    const elapsedMs = performance.now() - start;
    if (!reply.ok) return { ok: false, elapsedMs, reason: reply.code ?? "dispatch.refused" };
    const encoded = encodeAbiJson(reply.output);
    if (!encoded.ok) return { ok: false, elapsedMs, reason: "trial.non-json-output" };
    return {
      ok: isDeepStrictEqual(JSON.parse(encoded.json), row.expected), elapsedMs,
      outputDigest: digest(encoded.json),
    };
  } catch {
    return { ok: false, elapsedMs: performance.now() - start, reason: "trial.call-error" };
  }
}

/**
 * Internal evaluation of two private, already admitted compositions.
 * The candidate has passed R2; the old replica is freshly activated from
 * the original lock. The independent oracle is data, never a candidate hook.
 * Only the adapter may call this helper; never pass a running production parent.
 */
export async function runReplacementTrial(
  replica: CompositionResult, candidate: CompositionResult, target: string, frozen: FrozenTrial,
): Promise<ReplacementTrialReport> {
  const { plan, checkpoint, planDigest, checkpointDigest } = frozen;
  const report: ReplacementTrialReport = {
    status: "refused", planDigest, checkpointDigest, samples: [],
    baselineFinalMatches: false, candidateFinalMatches: false,
  };
  const refuse = (reason: string) => ({ ...report, reason });
  const routes = plan.cases.map(row => provider(replica, row.slotId));
  if (!routes.includes(target) || routes.some((id, i) => !id || id !== provider(candidate, plan.cases[i]!.slotId))) {
    return refuse("trial.requires-target-service-and-matching-routes");
  }
  // Require a complete independent final-state oracle at exactly the declared schemas.
  const schema = (slices: readonly SaveSlice[]) => sortedSlices(slices).map(({ moduleId, version }) => ({ moduleId, version }));
  if (!isDeepStrictEqual(schema(plan.expectedFinalSlices), schema(checkpoint.document.slices))) {
    return refuse("trial.final-schema");
  }
  if (replica.fingerprint !== checkpoint.document.fingerprint ||
      replica.profileName !== checkpoint.document.profileName ||
      replica.foundationsApi !== checkpoint.document.foundationsApi) {
    return { ...report, status: "baseline-invalid", reason: "trial.replica-identity" };
  }
  const restored = await restoreSave(replica, checkpoint.document);
  if (!restored.ok || restored.notices.length ||
      !isDeepStrictEqual([...restored.applied].sort(), checkpoint.document.slices.map(row => row.moduleId).sort()) ||
      !stateMatches(await captureSave(replica), checkpoint.document.slices)) {
    return { ...report, status: "baseline-invalid", reason: "trial.replica-checkpoint" };
  }
  // Equal ordered workload per arm; alternate first arm to reduce order bias.
  for (let i = 0; i < plan.cases.length; i += 1) {
    const row = plan.cases[i]!;
    let baseline: TrialObservation;
    let next: TrialObservation;
    if (i % 2 === 0) {
      baseline = await observe(replica, row);
      next = await observe(candidate, row);
    } else {
      next = await observe(candidate, row);
      baseline = await observe(replica, row);
    }
    report.samples.push({ index: i, slotId: row.slotId, baseline, candidate: next });
  }
  report.baselineFinalMatches = stateMatches(await captureSave(replica), plan.expectedFinalSlices);
  report.candidateFinalMatches = stateMatches(await captureSave(candidate), plan.expectedFinalSlices);
  report.status = !report.baselineFinalMatches || report.samples.some(row => !row.baseline.ok)
    ? "baseline-invalid"
    : !report.candidateFinalMatches || report.samples.some(row => !row.candidate.ok)
      ? "candidate-mismatch" : "matched";
  return report;
}
