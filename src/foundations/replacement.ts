import { analyzeModuleImpact, type ModuleImpactReport } from "./impact.ts";
import { backendOf, runExclusive, sessionOf, type CompositionResult, type ResolvedModule } from "./host.ts";
import { inProcessBackend } from "./backend.ts";
import { encodeAbiJson } from "./abi.ts";
import { freezeMigration, migrateCheckpoint, type StateMigrationPlan, type MigrationEvidence } from "./state-migration.ts";
import { captureSave, restoreSave, type CaptureReport, type SaveDocument, type SaveNotice } from "./save.ts";
import { inDirectMutation, inLane, inSaveZone } from "./save-zone.ts";

export type ReplacementReview =
  | { ok: false; reasons: string[] }
  | { ok: true; moduleId: string; fromVersion: string; toVersion: string; impact: ModuleImpactReport };

export type ReplacementRehearsal =
  | { status: "refused"; reasons: string[] }
  | { status: "discard-candidate"; reasons: string[]; notices: SaveNotice[] }
  | { status: "checkpoint-matched"; review: Extract<ReplacementReview, { ok: true }>; restored: string[]; notices: SaveNotice[] }
  | { status: "migration-matched"; review: Extract<ReplacementReview, { ok: true }>; restored: string[]; notices: SaveNotice[]; migration: MigrationEvidence };

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** For normalized host metadata and save JSON only. No executable payloads. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, row: unknown) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return row;
    return Object.fromEntries(Object.keys(row).sort(cmp).map(key => [key, (row as Record<string, unknown>)[key]]));
  });
}

function active(result: CompositionResult): boolean {
  return result.ok && result.runtimeActive && !result.quiesced &&
    result.modules.every(row => row.status === "active" && row.manifest !== undefined);
}

function contract(row: ResolvedModule, ignoreSave = false): unknown {
  // Preserve declarations, not presentation fields or the selected release number.
  return {
    moduleApi: row.manifest?.moduleApi, provides: row.provides, requires: row.requires,
    connectsTo: row.connectsTo, exposesSlots: row.exposesSlots,
    permissions: row.permissions, save: ignoreSave ? null : row.save ?? null,
  };
}

function graph(result: CompositionResult): string {
  const ordered = (rows: unknown[]) => rows.map(canonical).sort(cmp);
  return canonical({
    order: result.order,
    dependencies: ordered(result.dependencies),
    slots: ordered(result.slots.map(({ slotId, ownerId, kind, contract, contractVersion, required, mutates, status, contributors, contestedBy }) =>
      ({ slotId, ownerId, kind, contract, contractVersion, required, mutates, status, contributors, contestedBy }))),
    contributions: ordered(result.contributions.map(({ slotId, moduleId, id, order }) => ({ slotId, moduleId, id, order }))),
  });
}

/**
 * Strict first replacement profile: one release changes, all declared contracts,
 * state schemas and resolved wiring stay identical. Only trusted in-process
 * compositions are admitted by this pilot; it is not a security boundary.
 * It compares host-produced metadata, not package bytes or behavior.
 */
export function reviewReplacement(
  current: CompositionResult, candidate: CompositionResult, moduleId: string,
): ReplacementReview {
  return reviewOnRoute(current, candidate, moduleId, "trusted");
}

type RehearsalRoute = "trusted" | "locked-wasm";

function reviewOnRoute(
  current: CompositionResult, candidate: CompositionResult, moduleId: string, route: RehearsalRoute,
  migration?: StateMigrationPlan,
): ReplacementReview {
  const reasons: string[] = [];
  if (!active(current) || !active(candidate)) return { ok: false, reasons: ["replacement.inactive"] };
  if (current === candidate || sessionOf(current) === sessionOf(candidate)) {
    return { ok: false, reasons: ["replacement.same-session"] };
  }
  const a = backendOf(current);
  const b = backendOf(candidate);
  const admitted = route === "trusted"
    ? a === inProcessBackend && b === inProcessBackend
    : a !== b && a.id === "wasm-isolate" && b.id === "wasm-isolate" &&
      current.backendId === a.id && candidate.backendId === b.id &&
      current.limitsEnforced && candidate.limitsEnforced &&
      a.enforcesLimits && b.enforcesLimits &&
      current.grants.length === 0 && candidate.grants.length === 0 &&
      a.grants.length === 0 && b.grants.length === 0;
  if (!admitted || current.foundationsApi !== candidate.foundationsApi ||
      canonical(current.grants) !== canonical(candidate.grants)) {
    return { ok: false, reasons: ["replacement.backend"] };
  }
  const before = new Map(current.modules.map(row => [row.moduleId, row]));
  const after = new Map(candidate.modules.map(row => [row.moduleId, row]));
  if (before.size !== current.modules.length || after.size !== candidate.modules.length ||
      before.size !== after.size || [...before.keys()].some(id => !after.has(id))) {
    return { ok: false, reasons: ["replacement.module-set"] };
  }
  const old = before.get(moduleId);
  const next = after.get(moduleId);
  if (!old || !next || old.version === next.version) return { ok: false, reasons: ["replacement.release"] };
  if (migration && (route !== "locked-wasm" || old.save?.version !== migration.fromSchema ||
      next.save?.version !== migration.toSchema)) {
    return { ok: false, reasons: ["replacement.migration-schema"] };
  }
  for (const [id, row] of before) {
    const replacement = after.get(id)!;
    if (id !== moduleId && row.version !== replacement.version) reasons.push("replacement.other-release:" + id);
    const migrated = migration !== undefined && id === moduleId;
    if (canonical(contract(row, migrated)) !== canonical(contract(replacement, migrated))) reasons.push("replacement.contract:" + id);
  }
  if (graph(current) !== graph(candidate)) reasons.push("replacement.graph");
  if (reasons.length) return { ok: false, reasons: reasons.sort(cmp) };
  return { ok: true, moduleId, fromVersion: old.version, toVersion: next.version, impact: analyzeModuleImpact(current, [moduleId]) };
}

function sliceIds(result: CompositionResult): string[] {
  return result.modules.filter(row => row.save).map(row => row.moduleId).sort(cmp);
}

function complete(result: CompositionResult, document: SaveDocument): boolean {
  const expected = sliceIds(result);
  if (!Array.isArray(document.slices) || document.slices.length !== expected.length) return false;
  const versions = new Map(result.modules.map(row => [row.moduleId, row.save?.version]));
  return canonical(document.slices.map(row => row.moduleId).sort(cmp)) === canonical(expected) &&
    document.slices.every(row => row.version === versions.get(row.moduleId) && Object.hasOwn(row, "payload"));
}

function state(document: SaveDocument): string {
  return canonical([...document.slices].sort((a, b) => cmp(a.moduleId, b.moduleId)));
}

/**
 * Restore a caller-captured, host-produced checkpoint into a disposable,
 * independently composed trusted candidate and compare every declared slice.
 * Never dispatch, restore, or shut down the current composition here.
 * Caller exclusively owns the candidate during rehearsal, including read-only
 * calls, and must discard it on any non-matching outcome after restore starts.
 * Snapshot freshness and actual behavior/authority remain separate gates.
 * No activation, live cutover, atomic cross-composition transaction or rollback
 * guarantee is provided. Trusted hooks can have effects outside their state.
 */
export async function rehearseReplacement(
  current: CompositionResult, candidate: CompositionResult, moduleId: string, checkpoint: CaptureReport,
): Promise<ReplacementRehearsal> {
  return rehearseOnRoute(current, candidate, moduleId, checkpoint, "trusted");
}

/** Internal host helper for the package-owned, exact-lock Wasm route.
 * Backend metadata alone does not attest provenance or effective policy.
 * The package adapter must establish both before invoking this helper.
 * Not part of the Foundations public entry.
 */
export function rehearseIsolatedReplacement(
  current: CompositionResult, candidate: CompositionResult, moduleId: string, checkpoint: CaptureReport,
): Promise<ReplacementRehearsal> {
  return rehearseOnRoute(current, candidate, moduleId, checkpoint, "locked-wasm");
}

/** Internal exact-lock route; only the explicit target save schema may differ. */
export function rehearseMigratedReplacement(
  current: CompositionResult, candidate: CompositionResult, moduleId: string, checkpoint: CaptureReport, plan: unknown,
): Promise<ReplacementRehearsal> {
  let migration: StateMigrationPlan;
  try { migration = freezeMigration(plan); }
  catch { return Promise.resolve({ status: "refused", reasons: ["replacement.migration-plan"] }); }
  return rehearseOnRoute(current, candidate, moduleId, checkpoint, "locked-wasm", migration);
}

async function rehearseOnRoute(
  current: CompositionResult, candidate: CompositionResult, moduleId: string, checkpoint: CaptureReport,
  route: RehearsalRoute,
  migration?: StateMigrationPlan,
): Promise<ReplacementRehearsal> {
  const refuse = (reason: string): ReplacementRehearsal => ({ status: "refused", reasons: [reason] });
  if ([current, candidate].some(result => inSaveZone(result) || inLane(result) || inDirectMutation(result))) {
    return refuse("replacement.reentrant");
  }
  const review = reviewOnRoute(current, candidate, moduleId, route, migration);
  if (!review.ok) return { status: "refused", reasons: review.reasons };
  if (!checkpoint.ok || checkpoint.notices.length !== 0) return refuse("replacement.checkpoint");
  // Copy before queuing so later caller mutations do not alter this rehearsal.
  const encoded = encodeAbiJson(checkpoint.document);
  if (!encoded.ok) return refuse("replacement.checkpoint");
  let document: SaveDocument;
  try {
    document = JSON.parse(encoded.json) as SaveDocument;
    if (!document || document.foundationsApi !== current.foundationsApi || document.fingerprint !== current.fingerprint ||
        document.profileName !== current.profileName || !complete(current, document)) return refuse("replacement.checkpoint");
  } catch { return refuse("replacement.checkpoint"); }
  let transferred = document;
  if (migration) {
    try { transferred = migrateCheckpoint(document, moduleId, migration); }
    catch { return refuse("replacement.migration-transform"); }
  }
  if (!complete(candidate, transferred)) return refuse("replacement.migration-completeness");
  const expectedState = state(transferred);
  return runExclusive(candidate, async (): Promise<ReplacementRehearsal> => {
    const checked = reviewOnRoute(current, candidate, moduleId, route, migration);
    if (!checked.ok) return { status: "refused", reasons: checked.reasons };
    if (canonical(checked) !== canonical(review) || !complete(current, document) ||
        document.fingerprint !== current.fingerprint || document.profileName !== current.profileName ||
        !complete(candidate, transferred)) {
      return refuse("replacement.changed");
    }
    const notices: SaveNotice[] = [];
    const discard = (reason: string): ReplacementRehearsal => ({ status: "discard-candidate", reasons: [reason], notices });
    try {
      const restored = await restoreSave(candidate, transferred);
      notices.push(...restored.notices);
      if (!restored.ok || canonical([...restored.applied].sort(cmp)) !== canonical(sliceIds(candidate)) ||
          restored.notices.some(item => item.code !== "save.profile" && item.code !== "save.fingerprint")) {
        return discard("replacement.restore");
      }
      const captured = await captureSave(candidate);
      notices.push(...captured.notices);
      if (!captured.ok || captured.notices.length || !complete(candidate, captured.document) ||
          state(captured.document) !== expectedState) return discard("replacement.state-mismatch");
      if (!active(current) || !active(candidate)) return discard("replacement.inactive");
      const common = { review, restored: [...restored.applied].sort(cmp), notices };
      return migration ? { status: "migration-matched", ...common, migration: {
        fromSchema: migration.fromSchema, toSchema: migration.toSchema, renamedFields: migration.renames.length,
      } } : { status: "checkpoint-matched", ...common };
    } catch {
      return discard("replacement.hook-error");
    }
  }, "restore");
}
