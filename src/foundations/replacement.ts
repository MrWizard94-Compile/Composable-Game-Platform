import { analyzeModuleImpact, type ModuleImpactReport } from "./impact.ts";
import { backendOf, runExclusive, sessionOf, type CompositionResult, type ResolvedModule } from "./host.ts";
import { inProcessBackend } from "./backend.ts";
import { encodeAbiJson } from "./abi.ts";
import { freezeMigration, migrateCheckpoint, type StateMigrationPlan, type MigrationEvidence } from "./state-migration.ts";
import { captureSave, capturePinnedScopedCheckpoint, restoreSave, type CaptureReport, type SaveDocument, type SaveNotice, type SaveSlice, type ScopedCheckpoint } from "./save.ts";
import type { ScopedMaintenance, ScopedMaintenancePin } from "./scoped-maintenance.ts";
import { callService } from "./dispatch.ts";
import { inDirectMutation, inLane, inSaveZone } from "./save-zone.ts";

export type ReplacementReview =
  | { ok: false; reasons: string[] }
  | { ok: true; moduleId: string; fromVersion: string; toVersion: string; impact: ModuleImpactReport };

export type ReplacementRehearsal =
  | { status: "refused"; reasons: string[] }
  | { status: "discard-candidate"; reasons: string[]; notices: SaveNotice[] }
  | { status: "checkpoint-matched"; review: Extract<ReplacementReview, { ok: true }>; restored: string[]; notices: SaveNotice[] }
  | { status: "migration-matched"; review: Extract<ReplacementReview, { ok: true }>; restored: string[]; notices: SaveNotice[]; migration: MigrationEvidence }
  | { status: "scoped-transfer-matched"; review: Extract<ReplacementReview, { ok: true }>; restored: string[]; notices: SaveNotice[]; scope: string[] }
  | { status: "service-handoff-matched"; review: Extract<ReplacementReview, { ok: true }>; restored: string[]; notices: SaveNotice[]; scope: string[]; slotId: string; calls: number }
  | { status: "stateful-handoff-matched"; review: Extract<ReplacementReview, { ok: true }>; restored: string[]; notices: SaveNotice[]; scope: string[]; slotId: string; calls: number; finalTarget: SaveSlice; finalOutput: unknown };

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

export type ServiceHandoffPlan = { slotId: string; cases: { input: unknown; expected: unknown }[] };

/** Freeze the caller's independent oracle before any candidate invocation. */
export function freezeServiceHandoff(input: unknown): ServiceHandoffPlan {
  const encoded = encodeAbiJson(input);
  if (!encoded.ok || new TextEncoder().encode(encoded.json).byteLength > 256 * 1024) {
    throw Error("Service handoff requires bounded JSON.");
  }
  const plan: unknown = JSON.parse(encoded.json);
  const exact = (value: unknown, keys: string[]): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
  if (!exact(plan, ["slotId", "cases"]) || typeof plan.slotId !== "string" ||
      plan.slotId.length === 0 || !Array.isArray(plan.cases) || plan.cases.length < 1 ||
      plan.cases.length > 16 || !plan.cases.every(row => exact(row, ["input", "expected"]))) {
    throw Error("Service handoff requires one slot and 1–16 independent oracle cases.");
  }
  return plan as ServiceHandoffPlan;
}

/** A separate oracle contract for a disposable mutating service trial. */
export type StatefulHandoffPlan = {
  slotId: string;
  cases: { input: unknown; expected: unknown; expectedTargetPayload: unknown }[];
};

export function freezeStatefulHandoff(input: unknown): StatefulHandoffPlan {
  const encoded = encodeAbiJson(input);
  if (!encoded.ok || new TextEncoder().encode(encoded.json).byteLength > 256 * 1024) {
    throw Error("Stateful handoff requires bounded JSON.");
  }
  const plan: unknown = JSON.parse(encoded.json);
  const exact = (value: unknown, keys: string[]): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
  if (!exact(plan, ["slotId", "cases"]) || typeof plan.slotId !== "string" ||
      plan.slotId.length === 0 || !Array.isArray(plan.cases) || plan.cases.length < 1 ||
      plan.cases.length > 16 ||
      !plan.cases.every(row => exact(row, ["input", "expected", "expectedTargetPayload"]))) {
    throw Error("Stateful handoff requires one slot and 1–16 output/state oracle cases.");
  }
  return plan as StatefulHandoffPlan;
}

function mutatingTarget(result: CompositionResult, slotId: string, moduleId: string): boolean {
  const slot = result.slots.find(row => row.slotId === slotId);
  const providers = result.contributions.filter(row => row.slotId === slotId);
  return slot?.kind === "service" && slot.status === "ok" && slot.mutates === true &&
    providers.length === 1 && providers[0]?.moduleId === moduleId &&
    result.modules.some(row => row.moduleId === moduleId && row.save !== undefined);
}

/** Read-only preflight for the one-request transaction route. No candidate hook
 * or source write runs here; the actual admitted request must pass the full
 * stateful rehearsal again before any source commit. */
export async function preflightStatefulRoute(
  current: CompositionResult, candidate: CompositionResult, moduleId: string,
  maintenance: ScopedMaintenance, pin: ScopedMaintenancePin,
  plan: StatefulHandoffPlan, expectedSource: ScopedCheckpoint,
): Promise<ReplacementReview> {
  const refuse = (reason: string): ReplacementReview => ({ ok: false, reasons: [reason] });
  if ([current, candidate].some(result => inSaveZone(result) || inLane(result) || inDirectMutation(result))) {
    return refuse("replacement.reentrant");
  }
  const review = reviewOnRoute(current, candidate, moduleId, "locked-wasm");
  if (!review.ok) return review;
  if (!pin.valid() || plan.cases.length !== 1 || !maintenance.slots.includes(plan.slotId) ||
      !mutatingTarget(current, plan.slotId, moduleId) || !mutatingTarget(candidate, plan.slotId, moduleId)) {
    return refuse("replacement.stateful-route");
  }
  const source = await capturePinnedScopedCheckpoint(current, maintenance, pin);
  if (source.status !== "captured" || canonical(source.checkpoint.modules) !== canonical(review.impact.reviewRequired) ||
      canonical(source.checkpoint) !== canonical(expectedSource)) return refuse("replacement.stateful-source-precondition");
  const old = source.checkpoint.slices.find(row => row.moduleId === moduleId);
  if (!old || canonical(old.payload) === canonical(plan.cases[0]!.expectedTargetPayload)) {
    return refuse("replacement.stateful-no-change");
  }
  const again = reviewOnRoute(current, candidate, moduleId, "locked-wasm");
  return pin.valid() && again.ok && canonical(again) === canonical(review) ? review : refuse("replacement.changed");
}

/** Private observer over a single transferred candidate. The adapter supplies
 * the last independently committed source checkpoint, never caller input. */
export type RetainedStatefulObservation =
  | { ok: true; output: unknown; target: SaveSlice; document: SaveDocument }
  | { ok: false; reason: string };
export type RetainedStatefulObserver = (
  row: StatefulHandoffPlan["cases"][number], sourceBefore: ScopedCheckpoint,
) => Promise<RetainedStatefulObservation>;

export type RetainedServiceObservation =
  | { ok: true; output: unknown }
  | { ok: false; reason: string };
export type RetainedServiceObserver = (row: ServiceHandoffPlan["cases"][number]) => Promise<RetainedServiceObservation>;

function readOnlyTarget(result: CompositionResult, slotId: string, moduleId: string): boolean {
  const slot = result.slots.find(row => row.slotId === slotId);
  const providers = result.contributions.filter(row => row.slotId === slotId);
  return slot?.kind === "service" && slot.status === "ok" && slot.mutates === false &&
    providers.length === 1 && providers[0]?.moduleId === moduleId;
}

/**
 * R6 preflight on the private exact-lock route. Capture from the actual held
 * source fence, import only affected declared slices into a disposable
 * candidate, compare all candidate state, then recapture the same source
 * fence. This does not install a route or grant ongoing transfer authority.
 * The adapter owns candidate isolation and retirement. Caller owns the fence.
 */
export async function rehearseScopedTransfer(
  current: CompositionResult, candidate: CompositionResult, moduleId: string, maintenance: ScopedMaintenance,
  pin: ScopedMaintenancePin, handoff?: ServiceHandoffPlan,
  retain?: (observer: RetainedServiceObserver) => void,
  stateful?: StatefulHandoffPlan,
  expectedSource?: ScopedCheckpoint,
  retainStateful?: (observer: RetainedStatefulObserver, initial: SaveDocument) => void,
  retiredSource?: () => boolean,
): Promise<ReplacementRehearsal> {
  const refuse = (reason: string): ReplacementRehearsal => ({ status: "refused", reasons: [reason] });
  if ([current, candidate].some(result => inSaveZone(result) || inLane(result) || inDirectMutation(result))) {
    return refuse("replacement.reentrant");
  }
  const review = reviewOnRoute(current, candidate, moduleId, "locked-wasm");
  if (!review.ok) return { status: "refused", reasons: review.reasons };
  const scope = review.impact.reviewRequired;
  if (!pin.valid()) return refuse("replacement.scoped-source");
  if (retainStateful && (!stateful || !expectedSource)) return refuse("replacement.stateful-route");
  if (stateful && (handoff || retain || !maintenance.slots.includes(stateful.slotId) ||
      !mutatingTarget(current, stateful.slotId, moduleId) || !mutatingTarget(candidate, stateful.slotId, moduleId))) {
    return refuse("replacement.stateful-route");
  }
  if (handoff && (!maintenance.slots.includes(handoff.slotId) ||
      !readOnlyTarget(current, handoff.slotId, moduleId) || !readOnlyTarget(candidate, handoff.slotId, moduleId))) {
    return refuse("replacement.handoff-route");
  }
  const notices: SaveNotice[] = [];
  const discard = (reason: string): ReplacementRehearsal => ({ status: "discard-candidate", reasons: [reason], notices });
  try {
    const source = await capturePinnedScopedCheckpoint(current, maintenance, pin);
    if (source.status !== "captured" || canonical(source.checkpoint.modules) !== canonical(scope)) {
      return refuse("replacement.scoped-source");
    }
    if (expectedSource && canonical(source.checkpoint) !== canonical(expectedSource)) {
      return refuse("replacement.stateful-source-precondition");
    }
    // Capture the fresh candidate's entire declared state as an independent
    // witness for slices that must not receive import hooks.
    return await runExclusive(candidate, async (): Promise<ReplacementRehearsal> => {
      const checked = reviewOnRoute(current, candidate, moduleId, "locked-wasm");
      if (!checked.ok || canonical(checked) !== canonical(review)) return refuse("replacement.changed");
      const before = await captureSave(candidate);
      notices.push(...before.notices);
      if (!before.ok || before.notices.length || !complete(candidate, before.document)) {
        return discard("replacement.scoped-candidate-before");
      }
      const selected = new Map(source.checkpoint.slices.map(row => [row.moduleId, row]));
      const expected = before.document.slices.map(row => selected.get(row.moduleId) ?? row);
      if (selected.size !== source.checkpoint.slices.length ||
          before.document.slices.filter(row => scope.includes(row.moduleId)).length !== selected.size ||
          [...selected].some(([id, row]) => !scope.includes(id) ||
            !before.document.slices.some(old => old.moduleId === id && old.version === row.version))) {
        return discard("replacement.scoped-coverage");
      }
      // Ordinary restore receives a partial document on this exclusively
      // owned candidate only. Its missing-slice warnings must exactly match
      // the unaffected declared slices. No broad restore behavior changes.
      const omitted = before.document.slices.filter(row => !selected.has(row.moduleId)).map(row => row.moduleId).sort(cmp);
      const transferred = await restoreSave(candidate, {
        ...before.document, slices: source.checkpoint.slices,
      });
      notices.push(...transferred.notices);
      if (!transferred.ok ||
          canonical([...transferred.applied].sort(cmp)) !== canonical([...selected.keys()].sort(cmp)) ||
          transferred.notices.some(row => row.code !== "save.absent" || row.severity !== "warning") ||
          canonical(transferred.notices.map(row => row.moduleId).sort()) !== canonical(omitted)) {
        return discard("replacement.scoped-import");
      }
      const after = await captureSave(candidate);
      notices.push(...after.notices);
      if (!after.ok || after.notices.length || !complete(candidate, after.document) ||
          state(after.document) !== state({ ...before.document, slices: expected })) {
        return discard("replacement.scoped-state-mismatch");
      }
      if (stateful) {
        // All other candidate slices retain their independently captured values.
        // Do not infer the expected target value from a candidate response.
        const originalTarget = selected.get(moduleId);
        if (!originalTarget) return discard("replacement.stateful-coverage");
        const authority = () => {
          const checked = reviewOnRoute(current, candidate, moduleId, "locked-wasm");
          return pin.valid() && checked.ok && canonical(checked) === canonical(review) &&
            mutatingTarget(current, stateful.slotId, moduleId) && mutatingTarget(candidate, stateful.slotId, moduleId);
        };
        const sourceUnchanged = async (expectedBefore: ScopedCheckpoint) => {
          if (retiredSource?.()) return true;
          const observed = await capturePinnedScopedCheckpoint(current, maintenance, pin);
          return observed.status === "captured" && canonical(observed.checkpoint) === canonical(expectedBefore);
        };
        let targetState = originalTarget;
        let finalOutput: unknown;
        // Validate that this is a genuine sequence of state changes before
        // dispatching its first service request.
        let previous = canonical(originalTarget.payload);
        for (const row of stateful.cases) {
          const next = canonical(row.expectedTargetPayload);
          if (next === previous) return discard("replacement.stateful-no-change");
          previous = next;
        }
        const expectedDocument = (target: SaveSlice): SaveDocument => ({ ...before.document,
          slices: expected.map(slice => slice.moduleId === moduleId ? target : slice) });
        const checkCandidate = async (target: SaveSlice): Promise<boolean> => {
          const captured = await captureSave(candidate);
          notices.push(...captured.notices);
          const encodedState = encodeAbiJson(captured.document);
          return captured.ok && captured.notices.length === 0 && complete(candidate, captured.document) &&
            encodedState.ok && new TextEncoder().encode(encodedState.json).byteLength <= 256 * 1024 &&
            state(captured.document) === state(expectedDocument(target));
        };
        const observe: RetainedStatefulObserver = (row, sourceBefore) => runExclusive(candidate, async () => {
          const fail = (reason: string): RetainedStatefulObservation => ({ ok: false, reason });
          if (!authority() || !await sourceUnchanged(sourceBefore) || !authority()) {
            return fail("replacement.stateful-source");
          }
          if (retainStateful && (!await checkCandidate(targetState) || !authority())) {
            return fail("replacement.stateful-state");
          }
          const reply = await callService(candidate, stateful.slotId, JSON.parse(JSON.stringify(row.input)));
          const output = reply.ok ? encodeAbiJson(reply.output) : undefined;
          if (!reply.ok || reply.moduleId !== moduleId || !output?.ok ||
              new TextEncoder().encode(output.json).byteLength > 256 * 1024 ||
              canonical(JSON.parse(output.json)) !== canonical(row.expected)) {
            return fail("replacement.stateful-output");
          }
          const nextTarget = { ...originalTarget, payload: row.expectedTargetPayload };
          if (!await checkCandidate(nextTarget) || !authority()) return fail("replacement.stateful-state");
          if (!await sourceUnchanged(sourceBefore) || !authority()) return fail("replacement.stateful-source");
          targetState = nextTarget;
          return { ok: true, target: nextTarget, document: expectedDocument(nextTarget), output: JSON.parse(output.json) as unknown };
        });
        if (retainStateful) {
          if (!authority() || !await sourceUnchanged(source.checkpoint) || !authority()) {
            return discard("replacement.stateful-source");
          }
          retainStateful(observe, expectedDocument(originalTarget));
          return { status: "scoped-transfer-matched", review, scope: [...scope],
            restored: [...transferred.applied].sort(cmp), notices };
        }
        for (const row of stateful.cases) {
          const observed = await observe(row, source.checkpoint);
          if (!observed.ok) return discard(observed.reason);
          finalOutput = observed.output;
        }
        return { status: "stateful-handoff-matched", review, scope: [...scope],
          restored: [...transferred.applied].sort(cmp), notices, slotId: stateful.slotId,
          calls: stateful.cases.length, finalTarget: targetState, finalOutput };
      }
      // Keep the same independent state expectation throughout the window.
      // Qualification and retained execution share the same call oracle.
      const expectedState = state({ ...before.document, slices: expected });
      const authority = () => {
        const checked = reviewOnRoute(current, candidate, moduleId, "locked-wasm");
        return pin.valid() && checked.ok && canonical(checked) === canonical(review) &&
          handoff !== undefined && readOnlyTarget(candidate, handoff.slotId, moduleId);
      };
      const checkState = async () => {
        const unchanged = await captureSave(candidate);
        return unchanged.ok && unchanged.notices.length === 0 && complete(candidate, unchanged.document) &&
          state(unchanged.document) === expectedState;
      };
      const checkSource = async () => {
        if (retiredSource?.()) return true;
        const again = await capturePinnedScopedCheckpoint(current, maintenance, pin);
        return again.status === "captured" && canonical(again.checkpoint) === canonical(source.checkpoint);
      };
      const observe: RetainedServiceObserver = async row => {
        if (!authority() || !handoff) return { ok: false, reason: "replacement.handoff-authority" };
        const reply = await callService(candidate, handoff.slotId, JSON.parse(JSON.stringify(row.input)));
        const output = reply.ok ? encodeAbiJson(reply.output) : undefined;
        if (!reply.ok || reply.moduleId !== moduleId || !output?.ok ||
            new TextEncoder().encode(output.json).byteLength > 256 * 1024 ||
            canonical(JSON.parse(output.json)) !== canonical(row.expected)) {
          return { ok: false, reason: "replacement.handoff-output" };
        }
        if (!await checkState() || !authority()) return { ok: false, reason: "replacement.handoff-state" };
        return { ok: true, output: JSON.parse(output.json) as unknown };
      };
      if (handoff) {
        for (const row of handoff.cases) {
          const observation = await observe(row);
          if (!observation.ok) return discard(observation.reason);
        }
      }
      // An old or released handle can never be substituted by a fresh fence.
      // Affected source state must still equal the freshly captured source.
      const again = await capturePinnedScopedCheckpoint(current, maintenance, pin);
      if (again.status !== "captured" || canonical(again.checkpoint) !== canonical(source.checkpoint)) {
        return discard("replacement.scoped-source-changed");
      }
      const final = reviewOnRoute(current, candidate, moduleId, "locked-wasm");
      if (!final.ok || canonical(final) !== canonical(review)) return discard("replacement.changed");
      const common = { review, scope: [...scope], restored: [...transferred.applied].sort(cmp), notices };
      if (!pin.valid()) return discard("replacement.handoff-authority");
      if (handoff && retain) {
        // The adapter owns lifetime and serial admission. Before and after
        // each retained request, independently verify the original boundary.
        retain(row => runExclusive(candidate, async (): Promise<RetainedServiceObservation> => {
          if (!authority() || !await checkSource() || !await checkState() || !authority()) {
            return { ok: false, reason: "replacement.retained-precondition" };
          }
          const observed = await observe(row);
          if (!observed.ok) return observed;
          if (!await checkSource() || !authority()) {
            return { ok: false, reason: "replacement.retained-source" };
          }
          return observed;
        }, "service"));
      }
      return handoff
        ? { status: "service-handoff-matched", ...common, slotId: handoff.slotId, calls: handoff.cases.length }
        : { status: "scoped-transfer-matched", ...common };
    }, "restore");
  } catch {
    return discard("replacement.scoped-hook-error");
  }
}
