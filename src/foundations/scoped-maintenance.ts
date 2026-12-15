import type { CompositionResult } from "./host.ts";
import type { ServiceReport } from "./dispatch.ts";
import { analyzeModuleImpact } from "./impact.ts";
import { inDirectMutation, inLane, inSaveZone } from "./save-zone.ts";

type Operation = { slotId?: string; settled: Promise<void> };
type ScopedServiceRoute = { slotId: string; invoke(input: unknown): Promise<ServiceReport> };
type Fence = { retiring?: true; terminal?: true; retiredModule?: string; shutdownCleanup?: () => Promise<void>; route?: ScopedServiceRoute; slots: Set<string>; modules: Set<string>; capturing: boolean; unresolved?: true; pin?: ScopedMaintenancePin; matchesGraph: () => boolean };
type Ledger = { operations: Set<Operation>; admittedSteps: number; directCalls: number; sessionRetired: boolean; fence?: Fence };
const ledgers = new WeakMap<CompositionResult, Ledger>();
function ledger(result: CompositionResult): Ledger {
  let value = ledgers.get(result);
  if (!value) {
    value = { operations: new Set(), admittedSteps: 0, directCalls: 0, sessionRetired: false };
    ledgers.set(result, value);
  }
  return value;
}
function affected(operation: Operation, fence: Fence): boolean {
  // Capture/restore have whole-composition scope.
  return operation.slotId === undefined || fence.slots.has(operation.slotId);
}
function live(result: CompositionResult): boolean {
  return result.ok && result.runtimeActive && !result.quiesced;
}

/** Internal admission at public dispatch/save entry, before queueing or hooks.
 * A lease tracks the whole operation, not just its first callback.
 * No authority claim for independently acquired backend sessions or raw payloads.
 */
export function admitScopedOperation(result: CompositionResult, slotId?: string): (() => void) | undefined {
  const state = ledger(result);
  if (state.fence && (state.fence.retiring || slotId === undefined || state.fence.slots.has(slotId) ||
      ((state.fence.unresolved || state.fence.terminal) && !state.fence.matchesGraph()))) return undefined;
  let settle!: () => void;
  const operation: Operation = { slotId, settled: new Promise<void>(resolve => { settle = resolve; }) };
  state.operations.add(operation);
  return () => {
    if (state.operations.delete(operation)) settle();
  };
}
export const MAINTENANCE_REASON = "Dispatch route is fenced for scoped maintenance.";

/** Internal admission for a caller-owned multi-operation transaction.
 * Acquire before queueing and release only after its final commit/abort.
 * A transaction and scoped fence never coexist; no nested bypass authority.
 * This deliberately pauses even otherwise independent multi-operation steps.
 */
export function admitScopedStep(result: CompositionResult): (() => void) | undefined {
  const state = ledger(result);
  if (state.fence) return undefined;
  state.admittedSteps += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.admittedSteps -= 1;
  };
}

/** Direct session calls have no qualified route identity. They cannot overlap a fence. */
export function admitDirectSessionCall(result: CompositionResult): (() => void) | undefined {
  const state = ledger(result);
  if (state.fence) return undefined;
  state.directCalls += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.directCalls -= 1;
  };
}

/** A directly released session cannot establish a new maintenance boundary. */
export function noteScopedSessionRetirement(result: CompositionResult): void {
  ledger(result).sessionRetired = true;
}

/** Full composition shutdown invalidates maintenance; it is not a successful drain. */
export function invalidateScopedMaintenance(result: CompositionResult): void {
  const state = ledgers.get(result);
  if (state) delete state.fence;
}

/** Host metadata and payload identity witness, not an immutable graph or security proof. */
function graphStamp(result: CompositionResult): string {
  return JSON.stringify({
    profileName: result.profileName, foundationsApi: result.foundationsApi,
    fingerprint: result.fingerprint, backendId: result.backendId,
    grants: result.grants, limitsEnforced: result.limitsEnforced,
    order: result.order, modules: result.modules, slots: result.slots,
    dependencies: result.dependencies,
    contributions: result.contributions.map(({ slotId, moduleId, id, order }) => ({ slotId, moduleId, id, order })),
  });
}
function graphWitness(result: CompositionResult): () => boolean {
  const stamp = graphStamp(result);
  const payloads = result.contributions.map(row => row.payload);
  return () => {
    try {
      return graphStamp(result) === stamp && result.contributions.length === payloads.length &&
        result.contributions.every((row, i) => Object.is(row.payload, payloads[i]));
    } catch { return false; }
  };
}

export type ScopedDrainReport = { status: "drained" | "pending" | "inactive"; pending: number };
export type ScopedMaintenance = {
  readonly modules: readonly string[];
  readonly slots: readonly string[];
  /** Pending on timeout; the fence remains held until explicitly resumed. */
  drain(timeoutMs?: number): Promise<ScopedDrainReport>;
  /** Resume or abandon maintenance; refused during scoped I/O, while pinned, unresolved, or invalid. */
  resume(): boolean;
};

const handles = new WeakMap<ScopedMaintenance, { result: CompositionResult; fence: Fence }>();

/** Private continuation authority for a drained fence. Never exported by index.ts. */
export type ScopedMaintenancePin = Readonly<{ valid(): boolean; release(): void }>;

export function pinScopedMaintenance(result: CompositionResult, handle: ScopedMaintenance, retiredModule?: string): ScopedMaintenancePin | undefined {
  const state = ledgers.get(result);
  const owned = handles.get(handle);
  if (!state || !owned || owned.result !== result || state.fence !== owned.fence ||
      !live(result) || inLane(result) || inSaveZone(result) || inDirectMutation(result) ||
      owned.fence.pin || owned.fence.capturing || owned.fence.unresolved || owned.fence.retiring ||
      (retiredModule === undefined ? !!owned.fence.terminal : !owned.fence.terminal || owned.fence.retiredModule !== retiredModule || !!owned.fence.route || !!owned.fence.shutdownCleanup) || !owned.fence.matchesGraph() ||
      [...state.operations].some(op => affected(op, owned.fence))) return undefined;
  const fence = owned.fence;
  const pin: ScopedMaintenancePin = Object.freeze({
    valid: () => state.fence === fence && fence.pin === pin && live(result) && fence.matchesGraph(),
    release: () => {
      if (fence.pin !== pin) return;
      if (fence.capturing || fence.route) throw Error("Cannot release maintenance pin during scoped I/O or routing.");
      delete fence.pin;
    },
  });
  fence.pin = pin;
  return pin;
}

/** Internal, single-route publication under the authentic drained fence pin.
 * The adapter owns the independently qualified candidate and its retirement.
 * No general dispatch bypass, graph mutation, or public installation API. */
export function installScopedServiceRoute(
  result: CompositionResult, handle: ScopedMaintenance, pin: ScopedMaintenancePin,
  slotId: string, invoke: ScopedServiceRoute["invoke"], mutates = false, retiredModule?: string,
): (() => void) | undefined {
  const state = ledgers.get(result);
  const owned = handles.get(handle);
  if (!state || !owned || owned.result !== result || state.fence !== owned.fence ||
      owned.fence.pin !== pin || owned.fence.capturing || owned.fence.unresolved ||
      owned.fence.route || owned.fence.retiring || !pin.valid() || !owned.fence.slots.has(slotId) ||
      (owned.fence.terminal ? !retiredModule || owned.fence.retiredModule !== retiredModule || !owned.fence.shutdownCleanup : retiredModule !== undefined) ||
      [...state.operations].some(op => affected(op, owned.fence))) return undefined;
  const slot = result.slots.find(row => row.slotId === slotId);
  if (slot?.kind !== "service" || slot.status !== "ok" || slot.mutates !== mutates) return undefined;
  const fence = owned.fence;
  const route = { slotId, invoke };
  fence.route = route;
  return () => { if (fence.route === route) delete fence.route; };
}

/** Only a normal external service entry may use the published route.
 * An invalid witness still leaves the original slot fenced. */
export function scopedServiceRoute(result: CompositionResult, slotId: string): ScopedServiceRoute | undefined {
  const fence = ledgers.get(result)?.fence;
  if (!fence || fence.route?.slotId !== slotId || fence.retiring || fence.unresolved || !fence.pin?.valid() ||
      inLane(result) || inSaveZone(result) || inDirectMutation(result)) return undefined;
  return fence.route;
}

/** One irreversible host lifecycle operation. Require a completely idle
 * composition (the raw backend's retirement primitive is session-wide idle).
 * Refuse all admissions during shutdown/retirement, then reopen only the
 * previously independent declared routes. Never resume the retired source. */
export function admitScopedRetirement(result: CompositionResult, handle: ScopedMaintenance, moduleId: string, pin?: ScopedMaintenancePin) {
  const state = ledgers.get(result);
  const owned = handles.get(handle);
  if (!state || !owned || owned.result !== result || state.fence !== owned.fence ||
      !live(result) || inLane(result) || inSaveZone(result) || inDirectMutation(result) ||
      owned.fence.pin !== pin || (pin && !pin.valid()) || owned.fence.route || owned.fence.capturing || owned.fence.unresolved ||
      owned.fence.terminal || !owned.fence.matchesGraph() || !owned.fence.modules.has(moduleId) ||
      state.operations.size !== 0 || state.admittedSteps !== 0 || state.directCalls !== 0 || state.sessionRetired) {
    return undefined;
  }
  const fence = owned.fence;
  fence.terminal = true;
  fence.retiring = true;
  return {
    valid: () => state.fence === fence && fence.retiring === true && live(result) && fence.matchesGraph(),
    confirm: () => { if (state.fence === fence && fence.retiring && live(result) && fence.matchesGraph()) fence.retiredModule = moduleId; },
    release: () => { delete fence.retiring; },
  };
}

/** The terminal retirement witness replaces source capture only after a
 * confirmed shutdown and resource retirement under this exact pin. */
export function confirmedScopedRetirement(result: CompositionResult, handle: ScopedMaintenance,
  pin: ScopedMaintenancePin, moduleId: string): boolean {
  const owned = handles.get(handle);
  return !!owned && owned.result === result && ledgers.get(result)?.fence === owned.fence &&
    owned.fence.pin === pin && pin.valid() && !owned.fence.retiring && owned.fence.retiredModule === moduleId;
}

/** Bind retained candidate cleanup to the actual source's shutdown. */
export function attachScopedShutdown(result: CompositionResult, handle: ScopedMaintenance,
  pin: ScopedMaintenancePin, cleanup: () => Promise<void>, retiredModule?: string): (() => void) | undefined {
  const owned = handles.get(handle);
  if (!owned || owned.result !== result || ledgers.get(result)?.fence !== owned.fence ||
      owned.fence.pin !== pin || !pin.valid() || owned.fence.shutdownCleanup || owned.fence.retiring ||
      (retiredModule === undefined ? !!owned.fence.terminal : !owned.fence.terminal || owned.fence.retiredModule !== retiredModule)) return undefined;
  const fence = owned.fence;
  fence.shutdownCleanup = cleanup;
  return () => { if (fence.shutdownCleanup === cleanup) delete fence.shutdownCleanup; };
}

export function scopedShutdownCleanup(result: CompositionResult): (() => Promise<void>) | undefined {
  return ledgers.get(result)?.fence?.shutdownCleanup;
}

/** Internal capture admission. Neither a copied handle nor a caller-provided
 * module list confers access. Resume is refused while this lease is held.
 */
export function admitScopedCapture(result: CompositionResult, handle: ScopedMaintenance, pin?: ScopedMaintenancePin) {
  const state = ledgers.get(result);
  const owned = handles.get(handle);
  if (!state || !owned || owned.result !== result || state.fence !== owned.fence ||
      !live(result) || inLane(result) || inSaveZone(result) || inDirectMutation(result) ||
      owned.fence.capturing || owned.fence.unresolved || owned.fence.terminal || owned.fence.pin !== pin || !owned.fence.matchesGraph() ||
      [...state.operations].some(op => affected(op, owned.fence))) return undefined;
  const fence = owned.fence;
  const modules: ReadonlySet<string> = new Set(fence.modules);
  const expected = result.modules.filter(row => modules.has(row.moduleId) && row.save)
    .map(row => ({ moduleId: row.moduleId, version: row.save!.version }));
  let settle!: () => void;
  const operation: Operation = { settled: new Promise<void>(resolve => { settle = resolve; }) };
  fence.capturing = true;
  state.operations.add(operation);
  return {
    modules,
    expected,
    valid: () => state.fence === fence && fence.capturing && state.operations.has(operation) &&
      live(result) && fence.pin === pin && fence.matchesGraph(),
    markUnresolved: () => {
      if (state.fence === fence && state.operations.has(operation)) fence.unresolved = true;
    },
    release: () => {
      if (!state.operations.delete(operation)) return;
      fence.capturing = false;
      settle();
    },
  };
}

/**
 * Close affected public dispatch routes synchronously and drain operations
 * admitted before closure. Shared slots are fenced as a whole.
 * Caller is trusted, owns the composition and keeps its graph stable.
 * This is a dispatch boundary, not module suspension or an execution sandbox.
 * Cooperative multi-operation callers can register with admitScopedStep.
 * Do not use it to authorize live cutover, raw execution or lifecycle hooks.
 */
export function beginScopedMaintenance(result: CompositionResult, changed: readonly string[]): ScopedMaintenance {
  if (!live(result) || inLane(result) || inSaveZone(result) || inDirectMutation(result)) {
    throw Error("Scoped maintenance requires a live composition outside its hooks and lane.");
  }
  const state = ledger(result);
  if (state.fence) throw Error("Scoped maintenance is already held.");
  if (state.admittedSteps !== 0) throw Error("Scoped maintenance requires admitted multi-operation steps to settle.");
  if (state.directCalls !== 0 || state.sessionRetired) {
    throw Error("Scoped maintenance requires an unreleased session with no outstanding direct calls.");
  }
  const impact = analyzeModuleImpact(result, changed);
  const modules = new Set(impact.reviewRequired);
  const slots = new Set<string>();
  for (const slot of result.slots) {
    if (modules.has(slot.ownerId) ||
        result.contributions.some(row => row.slotId === slot.slotId && modules.has(row.moduleId))) {
      slots.add(slot.slotId);
    }
  }
  // Include declared routes even if an optional contribution is absent.
  for (const module of result.modules) {
    if (!modules.has(module.moduleId)) continue;
    for (const connection of module.connectsTo) slots.add(connection.slot);
  }
  const fence: Fence = { slots, modules, capturing: false, matchesGraph: graphWitness(result) };
  state.fence = fence;
  const owns = () => state.fence === fence;
  const valid = () => owns() && live(result) && !fence.unresolved && !fence.terminal && fence.matchesGraph();
  const pending = () => [...state.operations].filter(op => affected(op, fence));

  const handle: ScopedMaintenance = Object.freeze({
    modules: Object.freeze([...modules].sort()),
    slots: Object.freeze([...slots].sort()),
    async drain(timeoutMs = 1000): Promise<ScopedDrainReport> {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30000) {
        throw Error("Scoped drain timeout must be an integer from 0 to 30000 ms.");
      }
      // The original drain is not an idle proof once a candidate owns a route.
      if (!valid() || fence.route) return { status: "inactive", pending: pending().length };
      const admitted = pending();
      if (admitted.length === 0) return { status: "drained", pending: 0 };
      if (timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.all(admitted.map(op => op.settled)),
            new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
          ]);
        } finally { if (timer !== undefined) clearTimeout(timer); }
      }
      const remaining = pending().length;
      if (!valid()) return { status: "inactive", pending: remaining };
      return { status: remaining === 0 ? "drained" : "pending", pending: remaining };
    },
    resume(): boolean {
      if (!valid() || fence.capturing || fence.pin) return false;
      delete state.fence;
      return true;
    },
  });
  handles.set(handle, { result, fence });
  return handle;
}
