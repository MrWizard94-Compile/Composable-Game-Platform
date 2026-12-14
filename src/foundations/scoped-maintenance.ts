import type { CompositionResult } from "./host.ts";
import { analyzeModuleImpact } from "./impact.ts";
import { inDirectMutation, inLane, inSaveZone } from "./save-zone.ts";

type Operation = { slotId?: string; settled: Promise<void> };
type Fence = { slots: Set<string> };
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
  if (state.fence && (slotId === undefined || state.fence.slots.has(slotId))) return undefined;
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

export type ScopedDrainReport = { status: "drained" | "pending" | "inactive"; pending: number };
export type ScopedMaintenance = {
  readonly modules: readonly string[];
  readonly slots: readonly string[];
  /** Pending on timeout; the fence remains held until explicitly resumed. */
  drain(timeoutMs?: number): Promise<ScopedDrainReport>;
  /** Explicitly abandon maintenance or resume after drain; stale handles cannot resume a new fence. */
  resume(): boolean;
};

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
  const fence: Fence = { slots };
  state.fence = fence;
  const owns = () => state.fence === fence;
  const pending = () => [...state.operations].filter(op => affected(op, fence));

  return Object.freeze({
    modules: Object.freeze([...modules].sort()),
    slots: Object.freeze([...slots].sort()),
    async drain(timeoutMs = 1000): Promise<ScopedDrainReport> {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30000) {
        throw Error("Scoped drain timeout must be an integer from 0 to 30000 ms.");
      }
      if (!owns() || !live(result)) return { status: "inactive", pending: pending().length };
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
      if (!owns() || !live(result)) return { status: "inactive", pending: remaining };
      return { status: remaining === 0 ? "drained" : "pending", pending: remaining };
    },
    resume(): boolean {
      if (!owns()) return false;
      delete state.fence;
      return true;
    },
  });
}
