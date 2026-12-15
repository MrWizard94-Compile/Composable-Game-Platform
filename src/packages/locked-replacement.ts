import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { backendOf, callService, captureSave, restoreSave, type ExecutionPolicy } from "../foundations/index.ts";
import { rehearseIsolatedReplacement, rehearseMigratedReplacement, rehearseScopedTransfer, preflightStatefulRoute, freezeServiceHandoff, freezeStatefulHandoff, type StatefulHandoffPlan, type ServiceHandoffPlan, type RetainedServiceObserver, type RetainedStatefulObserver, type ReplacementRehearsal } from "../foundations/replacement.ts";
import { commitPinnedScopedTarget, freezeScopedCommitBefore, type CaptureReport, type ScopedCheckpoint, type ScopedTargetCommitReport, type SaveSlice, type SaveDocument } from "../foundations/save.ts";
import { attachScopedShutdown, confirmedScopedRetirement, installScopedServiceRoute, pinScopedMaintenance, type ScopedMaintenance, type ScopedMaintenancePin } from "../foundations/scoped-maintenance.ts";
import { encodeAbiJson } from "../foundations/abi.ts";
import { retireScopedModule, runExclusive } from "../foundations/host.ts";
import type { ServiceReport } from "../foundations/dispatch.ts";
import type { ResourceUsage, WasmBackend } from "../foundations/wasm-backend.ts";
import { validateProfile } from "../foundations/profile.ts";
import { projectLockModules, validateProjectLock } from "./project-lock.ts";
import { activateWasmProject, type ProjectActivation, type ProjectActivationModuleIdentity } from "./project-activation.ts";
import { createCutoverJournal, readCutoverJournal, MAX_CUTOVER_SEQUENCE, type CutoverJournalRecord } from "./cutover-journal.ts";
import { freezeTrial, runReplacementTrial, type FrozenTrial, type ReplacementTrialReport } from "./replacement-trial.ts";

/** Narrow R2 pilot envelope, applied identically to each separate activation. */
const PAGE = 65536;
const MAX_MODULES = 8;
const SNAPSHOT_BYTES = 8 * 1024 * 1024;
function policy(): ExecutionPolicy {
  return {
    allowGrants: [], allowCapabilities: [], maxHookMs: 1000,
    maxMemoryBytes: PAGE, maxBinaryBytes: PAGE,
    maxGuests: MAX_MODULES, maxTotalMemoryBytes: MAX_MODULES * PAGE,
    maxTotalBinaryBytes: MAX_MODULES * PAGE, isolateHeapMb: 16,
  };
}
type Baseline = { store: string; pending: boolean; terminal?: true; backend: WasmBackend; selection: ReturnType<typeof exactSelection> };
const baselines = new WeakMap<ProjectActivation, Baseline>();

export type LockedReplacementReport = {
  result: ReplacementRehearsal;
  currentModules: readonly ProjectActivationModuleIdentity[];
  candidateModules: readonly ProjectActivationModuleIdentity[];
  candidateBefore: ResourceUsage;
  candidateAfter: ResourceUsage;
  candidateLeaseReleased: true;
  /** Present only after an explicit matched-workload comparison. Null means R2 refused before the trial. */
  trial?: ReplacementTrialReport | null;
  replicaAfter?: ResourceUsage;
  /** Explicit commit only. Null means the trial did not qualify; never infer a commit from result. */
  commit?: ScopedTargetCommitReport | null;
};
export type RetainedServiceReply =
  | { status: "delivered"; index: number; output: unknown }
  | { status: "refused"; reason: "busy" | "closed" | "exhausted" }
  | { status: "failed"; reason: string; candidateLeaseReleased: true };
export type RetainedServiceRelease = { candidateAfter: ResourceUsage; candidateLeaseReleased: true };
export type RetainedServiceLease = Readonly<{
  slotId: string;
  modules: readonly ProjectActivationModuleIdentity[];
  totalRequests: number;
  /** Execute the next independently specified request, with no retry or fallback. */
  next(): Promise<RetainedServiceReply>;
  /** Stop admissions, wait for any admitted call, retire and unpin. */
  release(): Promise<RetainedServiceRelease>;
}>;
export type RetainedServiceOpen =
  | { status: "retained"; qualification: Extract<ReplacementRehearsal, { status: "service-handoff-matched" }>; lease: RetainedServiceLease }
  | { status: "not-retained"; result: ReplacementRehearsal; candidateAfter: ResourceUsage; candidateLeaseReleased: true };

export type RoutedServiceOpen =
  | { status: "routed"; qualification: Extract<ReplacementRehearsal, { status: "service-handoff-matched" }>;
      lease: Readonly<Omit<RetainedServiceLease, "next">> }
  | Extract<RetainedServiceOpen, { status: "not-retained" }>;

export type RoutedStatefulOpen =
  | { status: "armed"; lease: Readonly<Omit<RetainedServiceLease, "next">> }
  | { status: "not-armed"; reasons: string[]; candidateAfter: ResourceUsage; candidateLeaseReleased: true };

export type PermanentServiceOpen =
  | { status: "cutover"; qualification: Extract<ReplacementRehearsal, { status: "service-handoff-matched" }>;
      lease: Readonly<{ slotId: string; modules: readonly ProjectActivationModuleIdentity[]; release(): Promise<RetainedServiceRelease> }> }
  | { status: "not-cutover"; source: "unchanged" | "terminal"; reasons: string[]; candidateAfter: ResourceUsage; candidateLeaseReleased: true };

/** In-memory evidence of the last independently verified target slice, not a
 * whole-composition save or a crash-durable transaction log. */
export type PermanentStatefulCheckpoint = {
  sequence: number;
  release: { version: string; artifactDigest: string };
  target: SaveSlice;
};
export type RecoveredStatefulLease = Readonly<{ slotId: string; modules: readonly ProjectActivationModuleIdentity[];
  journalId: string; totalRequests: number; checkpoint(): PermanentStatefulCheckpoint; release(): Promise<RetainedServiceRelease>;
  extend(expectedSequence: number, requests: unknown): number;
  recover(expectedSequence: number, requests: unknown): Promise<RecoveredStatefulLease> }>;
export type PermanentStatefulOpen =
  | { status: "cutover"; qualification: Extract<ReplacementRehearsal, { status: "stateful-handoff-matched" }>;
      lease: Readonly<{ slotId: string; modules: readonly ProjectActivationModuleIdentity[];
        totalRequests: number; journalId: string; checkpoint(): PermanentStatefulCheckpoint; release(): Promise<RetainedServiceRelease>;
        extend(expectedSequence: number, requests: unknown): number;
        recover(expectedSequence: number, requests: unknown): Promise<RecoveredStatefulLease> }> }
  | Extract<PermanentServiceOpen, { status: "not-cutover" }>;

export type LockedReplacementCandidate = {
  readonly modules: readonly ProjectActivationModuleIdentity[];
  /** Rehearse once, then retire the candidate even on refusal. */
  rehearse(checkpoint: CaptureReport): Promise<LockedReplacementReport>;
  /** Run a bounded independent oracle on disposable old/new copies, never on the live baseline. */
  compare(checkpoint: CaptureReport, plan: unknown): Promise<LockedReplacementReport>;
  /** Explicit forward schema migration; no activation or behavioral qualification. */
  migrate(checkpoint: CaptureReport, plan: unknown): Promise<LockedReplacementReport>;
  /** Fresh same-schema scoped transfer rehearsal, then retire; no route switch. */
  rehearseScoped(maintenance: ScopedMaintenance): Promise<LockedReplacementReport>;
  /** One bounded read-only service window; no ongoing route ownership. */
  rehearseServiceHandoff(maintenance: ScopedMaintenance, plan: unknown): Promise<LockedReplacementReport>;
  /** Rehearse bounded state changes on a disposable candidate; never commit to source. */
  rehearseStatefulHandoff(maintenance: ScopedMaintenance, plan: unknown): Promise<LockedReplacementReport>;
  /** Qualify and retire a candidate, then compare-and-commit its target state to the original source. */
  commitStatefulHandoff(maintenance: ScopedMaintenance, plan: unknown, expectedSource: unknown): Promise<LockedReplacementReport>;
  /** Qualify, then retain one private route for a second frozen, finite workload. */
  retainServiceHandoff(maintenance: ScopedMaintenance, qualification: unknown, requests: unknown): Promise<RetainedServiceOpen>;
  /** Publish one qualified read-only route at the original public service entry, for a frozen workload. */
  routeServiceHandoff(maintenance: ScopedMaintenance, qualification: unknown, requests: unknown): Promise<RoutedServiceOpen>;
  /** Irreversible read-only cutover for a repeatable, independently qualified input set. */
  cutoverService(maintenance: ScopedMaintenance, qualification: unknown): Promise<PermanentServiceOpen>;
  /** Retire the original, then execute a finite independently specified stateful workload. */
  cutoverStateful(maintenance: ScopedMaintenance, qualification: unknown, requests: unknown, expectedSource: unknown): Promise<PermanentStatefulOpen>;
  /** Arm one mutating public request; acknowledge only after verified source commit. */
  routeStatefulCommit(maintenance: ScopedMaintenance, plan: unknown, expectedSource: unknown): Promise<RoutedStatefulOpen>;
  /** Retain one candidate for 2–16 verified, individually committed requests. */
  routeStatefulWindow(maintenance: ScopedMaintenance, plan: unknown, expectedSource: unknown): Promise<RoutedStatefulOpen>;
  /** Discard without transferring state; repeatable after successful cleanup. */
  discard(): Promise<void>;
};

function live(activation: ProjectActivation): boolean {
  return activation.ok && activation.composition.ok &&
    activation.composition.runtimeActive && !activation.composition.quiesced;
}
function backend(activation: ProjectActivation): WasmBackend {
  // Only called for activations created by this adapter using activateWasmProject.
  const selected = backendOf(activation.composition) as WasmBackend;
  if (selected.id !== "wasm-isolate" || !selected.enforcesLimits ||
      selected.grants.length !== 0 || typeof selected.resourceUsage !== "function") {
    throw Error("Locked replacement requires the owned Wasm backend.");
  }
  return selected;
}
function sameIdentity(a: ProjectActivationModuleIdentity, b: ProjectActivationModuleIdentity): boolean {
  return a.moduleId === b.moduleId && a.version === b.version &&
    a.runtime === b.runtime && a.packageTreeProfile === b.packageTreeProfile &&
    a.packageTreeDigest === b.packageTreeDigest && a.artifactDigest === b.artifactDigest &&
    a.files.length === b.files.length && a.files.every((path, i) => path === b.files[i]);
}
function exactSelection(store: string, profileInput: unknown, lockInput: unknown) {
  const profile = validateProfile(profileInput);
  const lock = validateProjectLock(lockInput);
  if (!profile.ok || !lock.ok) throw Error("Locked replacement requires a valid profile and lock.");
  const modules = projectLockModules(store, profile.profile, lock.lock);
  if (modules.length === 0 || modules.length > MAX_MODULES || modules.some(m => m.runtime !== "wasm-core")) {
    throw Error("Locked replacement requires one to eight exact Wasm modules.");
  }
  return { profile: profile.profile, lock: lock.lock, modules };
}
async function activate(store: string, selection: ReturnType<typeof exactSelection>) {
  const value = await activateWasmProject(store, selection.profile, selection.lock, {
    maxSnapshotBytes: SNAPSHOT_BYTES, policy: policy(),
  });
  if (!live(value) || value.modules.length !== selection.modules.length ||
      value.modules.some((row, i) => !sameIdentity(row, selection.modules[i]!))) {
    await value.shutdown();
    throw Error("Locked replacement activation refused or differed from the selected lock.");
  }
  return value;
}

/** Offline, disposable recovery proof. No route publication, state mutation
 * of a live source, or automatic continuation after process restart. The caller
 * supplies the expected latest sequence from an independent receipt. */
function canonicalRecovery(value: unknown): string {
  return JSON.stringify(value, (_key, row: unknown) =>
    row && typeof row === "object" && !Array.isArray(row)
      ? Object.fromEntries(Object.keys(row).sort().map(key => [key, (row as Record<string, unknown>)[key]])) : row);
}
async function restoreRecoveryDocument(activation: ProjectActivation, document: SaveDocument): Promise<string[]> {
  const initial = await captureSave(activation.composition);
  const schema = (doc: SaveDocument) => JSON.stringify(doc.slices.map(({ moduleId, version }) => ({ moduleId, version })));
  if (!initial.ok || initial.notices.length || initial.document.fingerprint !== document.fingerprint ||
      initial.document.profileName !== document.profileName || initial.document.foundationsApi !== document.foundationsApi ||
      schema(initial.document) !== schema(document)) throw Error("Recovery composition or state schema differs.");
  const applied = await restoreSave(activation.composition, document);
  const after = await captureSave(activation.composition);
  if (!applied.ok || applied.notices.length || !after.ok || after.notices.length ||
      canonicalRecovery(after.document) !== canonicalRecovery(document) ||
      canonicalRecovery([...applied.applied].sort()) !== canonicalRecovery(document.slices.map(row => row.moduleId).sort())) {
    throw Error("Recovery import or complete state verification failed.");
  }
  return [...applied.applied].sort();
}

export async function verifyCutoverRecovery(storeDirectory: string, profile: unknown, lock: unknown,
  journalId: string, expectedSequence: number): Promise<{ checkpoint: PermanentStatefulCheckpoint; restored: string[] }> {
  const store = resolve(storeDirectory);
  const selection = exactSelection(store, profile, lock);
  const record: CutoverJournalRecord = readCutoverJournal(store, journalId, expectedSequence);
  if (record.modules.length !== selection.modules.length ||
      record.modules.some((row, i) => !sameIdentity(row, selection.modules[i]!))) {
    throw Error("Recovery lock differs from the persisted exact release set.");
  }
  const target = record.document.slices.find(row => row.moduleId === record.checkpoint.target.moduleId);
  const identity = selection.modules.find(row => row.moduleId === record.checkpoint.target.moduleId);
  if (!target || !identity || identity.version !== record.checkpoint.release.version ||
      identity.artifactDigest !== record.checkpoint.release.artifactDigest ||
      JSON.stringify(target) !== JSON.stringify(record.checkpoint.target)) throw Error("Recovery target identity differs.");
  const activation = await activate(store, selection);
  const retire = retirement(store, activation, backend(activation));
  try {
    const restored = await restoreRecoveryDocument(activation, record.document);
    return { checkpoint: record.checkpoint, restored };
  } finally { await retire(); }
}

/** Validate a frozen continuation against the independently acknowledged prefix. */
function continuationPlan(input: unknown, slotId: string, checkpoint: PermanentStatefulCheckpoint): StatefulHandoffPlan {
  const plan = freezeStatefulHandoff(input);
  if (plan.slotId !== slotId || checkpoint.sequence + plan.cases.length > MAX_CUTOVER_SEQUENCE) throw Error("Recovery continuation refused.");
  let previous = canonicalRecovery(checkpoint.target.payload);
  for (const row of plan.cases) {
    const next = canonicalRecovery(row.expectedTargetPayload);
    if (next === previous) throw Error("Recovery continuation requires state changes.");
    previous = next;
  }
  return plan;
}

/** One explicit reattachment per failed owner on the same live terminal source. The original
 * lease is the sole caller; no journal-only route authority or automatic retry. */
async function recoverStatefulRoute(current: ProjectActivation, owner: Baseline,
  maintenance: ScopedMaintenance, moduleId: string, selection: ReturnType<typeof exactSelection>,
  journal: ReturnType<typeof createCutoverJournal>, initial: CutoverJournalRecord,
  plan: StatefulHandoffPlan): Promise<RecoveredStatefulLease> {
  const pin = pinScopedMaintenance(current.composition, maintenance, moduleId);
  if (!pin) throw Error("Recovery terminal authority refused.");
  const confirmed = () => confirmedScopedRetirement(current.composition, maintenance, pin, moduleId);
  let activation: ProjectActivation | undefined;
  let retire: (() => Promise<void>) | undefined;
  let selected: WasmBackend | undefined;
  let removeRoute: (() => void) | undefined;
  let detach: (() => void) | undefined;
  let call: Promise<ServiceReport> | undefined;
  let closing: Promise<RetainedServiceRelease> | undefined;
  let closed: RetainedServiceRelease | undefined;
  let stopped = false;
  let checking = false;
  let last = initial;
  let recoverable = false;
  let recoveryUsed = false;
  let opening: Promise<RecoveredStatefulLease> | undefined;
  function close(): Promise<RetainedServiceRelease> {
    if (closed) return Promise.resolve(closed);
    if (closing) return closing;
    stopped = true;
    removeRoute?.();
    removeRoute = undefined;
    closing = (async () => {
      await retire?.();
      pin!.release();
      detach?.();
      owner.pending = false;
      if (!selected) throw Error("Recovery activation was not acquired.");
      closed = { candidateAfter: selected.resourceUsage(), candidateLeaseReleased: true };
      return closed;
    })().finally(() => { closing = undefined; });
    return closing;
  }
  async function release() {
    stopped = true;
    if (call) { try { await call; } catch { /* cleanup only */ } }
    return close();
  }
  owner.pending = true;
  detach = attachScopedShutdown(current.composition, maintenance, pin, async () => {
    stopped = true;
    try { await opening; } catch { /* still clean up */ }
    if (activation) await release();
  }, moduleId);
  if (!detach) { pin.release(); owner.pending = false; throw Error("Recovery shutdown ownership refused."); }
  opening = (async () => {
    let keep = false;
    try {
      activation = await activate(owner.store, selection);
      selected = backend(activation);
      retire = retirement(owner.store, activation, selected);
      const composition = activation.composition;
      await restoreRecoveryDocument(activation, initial.document);
      if (!confirmed() || stopped) throw Error("Recovery authority changed.");
      const slot = composition.slots.find(row => row.slotId === plan.slotId);
      const providers = composition.contributions.filter(row => row.slotId === plan.slotId);
      if (slot?.kind !== "service" || slot.status !== "ok" || slot.mutates !== true ||
          providers.length !== 1 || providers[0]?.moduleId !== moduleId) throw Error("Recovery route differs.");
      const contributionId = providers[0]!.id;
      const refuse = (reason: string): ServiceReport => ({ ok: false, slotId: plan.slotId, reason });
      const checkpoint = () => JSON.parse(JSON.stringify(last.checkpoint)) as PermanentStatefulCheckpoint;
      const journalMatches = () => canonicalRecovery(readCutoverJournal(owner.store, journal.id, last.sequence)) === canonicalRecovery(last);
      if (!journalMatches()) throw Error("Recovery journal changed.");
      const extend = (expectedSequence: number, requests: unknown): number => {
        if (checking || call || stopped || !confirmed() || expectedSequence !== last.sequence ||
            last.sequence - initial.sequence !== plan.cases.length) throw Error("Workload extension refused.");
        checking = true;
        try {
          const continuation = continuationPlan(requests, plan.slotId, last.checkpoint);
          if (stopped || !confirmed() || !journalMatches()) throw Error("Workload extension refused.");
          plan.cases.push(...continuation.cases);
          return plan.cases.length;
        } finally { checking = false; }
      };
      const recover = async (expectedSequence: number, requests: unknown): Promise<RecoveredStatefulLease> => {
        if (!recoverable || recoveryUsed || !closed || owner.pending || !live(current) ||
            expectedSequence !== last.sequence) throw Error("Recovery continuation refused.");
        const continuation = continuationPlan(requests, plan.slotId, last.checkpoint);
        if (recoveryUsed || owner.pending || !live(current) || !journalMatches()) throw Error("Recovery continuation refused.");
        recoveryUsed = true;
        return recoverStatefulRoute(current, owner, maintenance, moduleId, selection, journal, last, continuation);
      };
      removeRoute = installScopedServiceRoute(current.composition, maintenance, pin, plan.slotId,
        (input): Promise<ServiceReport> => {
          if (checking || call) return Promise.resolve(refuse("replacement.route-busy"));
          if (stopped || !confirmed()) return Promise.resolve(refuse("replacement.route-closed"));
          const row = plan.cases[last.sequence - initial.sequence];
          if (!row) return Promise.resolve(refuse("replacement.route-exhausted"));
          checking = true;
          let encoded: ReturnType<typeof encodeAbiJson>;
          try { encoded = encodeAbiJson(input); } finally { checking = false; }
          if (!encoded.ok || encoded.json !== JSON.stringify(row.input)) return Promise.resolve(refuse("replacement.route-input"));
          if (stopped || !confirmed()) return Promise.resolve(refuse("replacement.route-closed"));
          const pending = Promise.resolve().then(async (): Promise<ServiceReport> => {
            try {
              const reply = await runExclusive(composition, async (): Promise<ServiceReport> => {
                if (!confirmed() || !journalMatches()) return refuse("replacement.recovery-authority");
                const before = await captureSave(composition);
                if (!before.ok || before.notices.length || canonicalRecovery(before.document) !== canonicalRecovery(last.document)) {
                  return refuse("replacement.stateful-state");
                }
                const observed = await callService(composition, plan.slotId, JSON.parse(JSON.stringify(row.input)));
                const output = observed.ok ? encodeAbiJson(observed.output) : undefined;
                if (!observed.ok || observed.moduleId !== moduleId || observed.contributionId !== contributionId ||
                    !output?.ok || Buffer.byteLength(output.json) > 256 * 1024 ||
                    canonicalRecovery(JSON.parse(output.json)) !== canonicalRecovery(row.expected)) return refuse("replacement.stateful-output");
                const target = { ...last.checkpoint.target, payload: row.expectedTargetPayload };
                const document = { ...last.document, slices: last.document.slices.map(slice => slice.moduleId === moduleId ? target : slice) };
                const after = await captureSave(composition);
                const encodedState = encodeAbiJson(after.document);
                if (!after.ok || after.notices.length || !encodedState.ok || Buffer.byteLength(encodedState.json) > 256 * 1024 ||
                    canonicalRecovery(after.document) !== canonicalRecovery(document) || !confirmed() || !journalMatches()) {
                  return refuse("replacement.stateful-state");
                }
                const next: CutoverJournalRecord = { ...last, sequence: last.sequence + 1, document,
                  checkpoint: { ...last.checkpoint, sequence: last.sequence + 1, target } };
                journal.append(next);
                last = next;
                return { ok: true, slotId: plan.slotId, moduleId, contributionId,
                  output: JSON.parse(output.json) as unknown, routedRelease: { ...last.checkpoint.release } };
              }, "service");
              if (!reply.ok) {
                const canRecover = !stopped && confirmed() && journalMatches() &&
                  (reply.reason === "replacement.stateful-output" || reply.reason === "replacement.stateful-state");
                await close();
                recoverable = canRecover;
              }
              return reply;
            } catch (error) { await close(); throw error; }
          }).finally(() => { call = undefined; });
          call = pending;
          return pending;
        }, true, moduleId);
      if (!removeRoute) throw Error("Recovery route publication refused.");
      keep = true;
      return Object.freeze({ slotId: plan.slotId, modules: activation.modules,
        journalId: journal.id, get totalRequests() { return plan.cases.length; }, checkpoint, extend, recover, release });
    } finally {
      if (!keep) {
        if (activation) await close();
        else { pin.release(); detach?.(); owner.pending = false; }
      }
    }
  })();
  return opening;
}

/**
 * Explicitly open an independently owned baseline on the fixed R2 route.
 * No source fetching, automatic activation, JS opt-in or deployment.
 * Caller owns the baseline until normal ProjectActivation shutdown.
 */
export async function openLockedWasmBaseline(
  storeDirectory: string, profile: unknown, lock: unknown,
): Promise<ProjectActivation> {
  const store = resolve(storeDirectory);
  const selection = exactSelection(store, profile, lock);
  const current = await activate(store, selection);
  try {
    baselines.set(current, { store, pending: false, backend: backend(current), selection });
    return current;
  } catch (error) {
    await current.shutdown();
    throw error;
  }
}

/**
 * Prepare exactly one candidate against the live, adapter-owned baseline.
 * Compare exact ordered package identities before acquiring the candidate lease.
 * The host must keep the baseline owner and its backend private and unchanged.
 * This is trusted host tooling, not an untrusted lock or authorization service.
 */
export async function prepareLockedWasmReplacement(
  current: ProjectActivation, profileInput: unknown, lockInput: unknown, moduleId: string,
): Promise<LockedReplacementCandidate> {
  const registered = baselines.get(current);
  if (!registered || !live(current) || registered.pending || registered.terminal || backendOf(current.composition) !== registered.backend) {
    throw Error("Locked replacement requires an available adapter-owned baseline.");
  }
  // Capture a nonoptional owner for the nested asynchronous cleanup function.
  const owner: Baseline = registered;
  const selection = exactSelection(owner.store, profileInput, lockInput);
  if (selection.profile.profileId !== current.profileId ||
      selection.modules.length !== current.modules.length) throw Error("Replacement project identity differs.");
  let changed = false;
  for (let i = 0; i < current.modules.length; i += 1) {
    const a = current.modules[i]!;
    const b = selection.modules[i]!;
    if (a.moduleId !== b.moduleId) throw Error("Replacement module set or order differs.");
    if (a.moduleId === moduleId) {
      if (a.version === b.version || a.packageTreeDigest === b.packageTreeDigest) {
        throw Error("Replacement requires a different exact target release.");
      }
      changed = true;
    } else if (!sameIdentity(a, b)) throw Error("Replacement changes an unrelated locked release.");
  }
  if (!changed) throw Error("Replacement target is absent.");
  owner.pending = true;
  let candidate: ProjectActivation;
  try {
    candidate = await activate(owner.store, selection);
  } catch (error) {
    owner.pending = false;
    throw error;
  }
  const selectedBackend = backend(candidate);
  let used = false;
  let rehearsal: Promise<LockedReplacementReport> | undefined;
  let retaining: Promise<RetainedServiceOpen> | undefined;
  let retainedCall: Promise<RetainedServiceReply> | undefined;
  let statefulOpening: Promise<RoutedStatefulOpen> | undefined;
  let statefulCall: Promise<ServiceReport> | undefined;
  let permanentOpening: Promise<PermanentServiceOpen | PermanentStatefulOpen> | undefined;
  let permanentCall: Promise<ServiceReport> | undefined;
  let detachShutdown: (() => void) | undefined;
  let stopRetained = false;
  let closing: Promise<void> | undefined;
  let closed = false;
  let transferPin: ScopedMaintenancePin | undefined;
  let removeRoute: (() => void) | undefined;
  let replica: ProjectActivation | undefined;
  let replicaBackend: WasmBackend | undefined;

  // Retain every observed shutdown diagnostic across retries; a repeated
  // shutdown's empty diagnostic list cannot erase the earlier failure.
  const retire = retirement(owner.store, candidate, selectedBackend);
  let retireReplica: (() => Promise<void>) | undefined;

  function close(): Promise<void> {
    if (closed) return Promise.resolve();
    if (closing) return closing;
    removeRoute?.();
    removeRoute = undefined;
    closing = (async () => {
      const failures: unknown[] = [];
      if (retireReplica) {
        try { await retireReplica(); } catch (error) { failures.push(error); }
      }
      try { await retire(); } catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, "Replacement retirement was not verified.");
      transferPin?.release();
      transferPin = undefined;
      detachShutdown?.();
      detachShutdown = undefined;
      closed = true;
      owner.pending = false;
    })().finally(() => { closing = undefined; });
    return closing;
  }

  function run(checkpoint: CaptureReport | undefined, frozen?: FrozenTrial, migration?: { plan: unknown }, maintenance?: ScopedMaintenance, handoff?: ServiceHandoffPlan, stateful?: StatefulHandoffPlan, expectedSource?: ScopedCheckpoint): Promise<LockedReplacementReport> {
    if (used || closed || closing) throw Error("Replacement candidate has already been used or discarded.");
    used = true;
    rehearsal = (async () => {
      const candidateBefore = selectedBackend.resourceUsage();
      let result: ReplacementRehearsal;
      let trial: ReplacementTrialReport | null = null;
      let commit: ScopedTargetCommitReport | null = null;
      try {
        if (maintenance) {
          transferPin = pinScopedMaintenance(current.composition, maintenance);
          result = transferPin
            ? await rehearseScopedTransfer(current.composition, candidate.composition, moduleId, maintenance, transferPin, handoff, undefined, stateful, expectedSource)
            : { status: "refused", reasons: ["replacement.scoped-source"] };
        } else {
          if (!checkpoint) throw Error("Replacement checkpoint is required.");
          result = migration
            ? await rehearseMigratedReplacement(current.composition, candidate.composition, moduleId, checkpoint, migration.plan)
            : await rehearseIsolatedReplacement(current.composition, candidate.composition, moduleId, checkpoint);
        }
        if (expectedSource && maintenance && transferPin && result.status === "stateful-handoff-matched") {
          // Retirement is independently verified before any source write.
          // close() later releases the pin, not the caller's maintenance fence.
          await retire();
          commit = await commitPinnedScopedTarget(current.composition, maintenance, transferPin,
            expectedSource, result.finalTarget);
        }
        if (frozen && result.status === "checkpoint-matched") {
          // Reopen the exact old lock; no hooks or trial calls on the live parent.
          replica = await activate(owner.store, owner.selection);
          replicaBackend = backend(replica);
          retireReplica = retirement(owner.store, replica, replicaBackend);
          trial = await runReplacementTrial(replica.composition, candidate.composition, moduleId, frozen);
        }
      } finally {
        await close();
      }
      return {
        result, currentModules: current.modules, candidateModules: candidate.modules,
        candidateBefore, candidateAfter: selectedBackend.resourceUsage(), candidateLeaseReleased: true,
        ...(frozen ? { trial, ...(replicaBackend ? { replicaAfter: replicaBackend.resourceUsage() } : {}) } : {}),
        ...(expectedSource ? { commit } : {}),
      };
    })();
    return rehearsal;
  }

  async function releaseRetained(): Promise<RetainedServiceRelease> {
    stopRetained = true;
    const pending = retainedCall;
    if (pending) {
      try { await pending; } catch { /* retry retirement, never restore admission */ }
    }
    await close();
    return { candidateAfter: selectedBackend.resourceUsage(), candidateLeaseReleased: true };
  }

  function retainService(maintenance: ScopedMaintenance, qualification: unknown, requests: unknown, routed = false): Promise<RetainedServiceOpen> {
    const plan = freezeServiceHandoff(qualification);
    const workload = freezeServiceHandoff(requests);
    if (plan.slotId !== workload.slotId) throw Error("Retained service workload must use the qualified slot.");
    if (used || closed || closing) throw Error("Replacement candidate has already been used or discarded.");
    used = true;
    retaining = (async (): Promise<RetainedServiceOpen> => {
      let keep = false;
      let result: ReplacementRehearsal;
      try {
        transferPin = pinScopedMaintenance(current.composition, maintenance);
        // Keep the observer private; no composition or backend reference is
        // returned by the lease.
        const holder: { observer?: RetainedServiceObserver } = {};
        result = transferPin
          ? await rehearseScopedTransfer(current.composition, candidate.composition, moduleId,
              maintenance, transferPin, plan, observe => { holder.observer = observe; })
          : { status: "refused", reasons: ["replacement.scoped-source"] };
        if (result.status === "service-handoff-matched" && holder.observer && transferPin?.valid()) {
          const observer = holder.observer;
          let index = 0;
          const lease: RetainedServiceLease = Object.freeze({
            slotId: plan.slotId, modules: candidate.modules, totalRequests: workload.cases.length,
            next(): Promise<RetainedServiceReply> {
              if (stopRetained || closed || closing) return Promise.resolve({ status: "refused", reason: "closed" });
              if (retainedCall) return Promise.resolve({ status: "refused", reason: "busy" });
              if (index === workload.cases.length) return Promise.resolve({ status: "refused", reason: "exhausted" });
              const admitted = index++;
              // Publish admission before invoking any asynchronous hook.
              const pending = Promise.resolve().then(async (): Promise<RetainedServiceReply> => {
                let observation: Awaited<ReturnType<RetainedServiceObserver>>;
                try { observation = await observer(workload.cases[admitted]!); }
                catch { observation = { ok: false, reason: "replacement.retained-call-error" }; }
                if (!observation.ok) {
                  stopRetained = true;
                  await close();
                  return { status: "failed", reason: observation.reason, candidateLeaseReleased: true };
                }
                return { status: "delivered", index: admitted, output: observation.output };
              }).finally(() => { retainedCall = undefined; });
              retainedCall = pending;
              return pending;
            },
            release: releaseRetained,
          });
          if (routed) {
            const identity = candidate.modules.find(row => row.moduleId === moduleId);
            const contribution = candidate.composition.contributions.find(row => row.slotId === plan.slotId && row.moduleId === moduleId);
            if (!identity || !contribution) throw Error("Qualified route identity is missing.");
            const refuse = (reason: string): ServiceReport => ({ ok: false, slotId: plan.slotId, reason });
            let checkingInput = false;
            removeRoute = installScopedServiceRoute(current.composition, maintenance, transferPin, plan.slotId,
              async (input): Promise<ServiceReport> => {
                if (stopRetained || closed || closing) return refuse("replacement.route-closed");
                if (retainedCall || checkingInput) return refuse("replacement.route-busy");
                const row = workload.cases[index];
                if (!row) return refuse("replacement.route-exhausted");
                // Encoding caller objects can execute getters. Do not permit a
                // reentrant dispatch to consume the case during input validation.
                checkingInput = true;
                let actual: ReturnType<typeof encodeAbiJson>;
                try { actual = encodeAbiJson(input); }
                finally { checkingInput = false; }
                // Exact JSON byte equality, including object key order. Dispatch
                // uses the frozen independent input, never caller-owned objects.
                if (!actual.ok || actual.json !== JSON.stringify(row.input)) return refuse("replacement.route-input");
                const delivered = await lease.next();
                if (delivered.status !== "delivered") return refuse(delivered.reason);
                return { ok: true, slotId: plan.slotId, moduleId, contributionId: contribution.id,
                  output: delivered.output, routedRelease: { version: identity.version, artifactDigest: identity.artifactDigest } };
              });
            if (!removeRoute) {
              return { status: "not-retained", result: { status: "discard-candidate",
                reasons: ["replacement.route-authority"], notices: result.notices },
                candidateAfter: await close().then(() => selectedBackend.resourceUsage()), candidateLeaseReleased: true };
            }
          }
          keep = true;
          return { status: "retained", qualification: result, lease };
        }
        if (result.status === "service-handoff-matched") {
          result = { status: "discard-candidate", reasons: ["replacement.retained-authority"], notices: result.notices };
        }
      } finally {
        if (!keep) await close();
      }
      return { status: "not-retained", result, candidateAfter: selectedBackend.resourceUsage(), candidateLeaseReleased: true };
    })();
    return retaining;
  }

  async function releasePermanent(): Promise<RetainedServiceRelease> {
    stopRetained = true;
    if (permanentCall) {
      try { await permanentCall; } catch { /* retry cleanup only */ }
    }
    await close();
    return { candidateAfter: selectedBackend.resourceUsage(), candidateLeaseReleased: true };
  }

  function cutoverService(maintenance: ScopedMaintenance, qualification: unknown): Promise<PermanentServiceOpen> {
    const plan = freezeServiceHandoff(qualification);
    const cases = new Map(plan.cases.map(row => [JSON.stringify(row.input), row]));
    if (cases.size !== plan.cases.length) throw Error("Permanent service qualification requires unique exact JSON inputs.");
    if (used || closed || closing) throw Error("Replacement candidate has already been used or discarded.");
    used = true;
    const opening = (async (): Promise<PermanentServiceOpen> => {
      let keep = false;
      let source: "unchanged" | "terminal" = "unchanged";
      let reasons = ["replacement.cutover-authority"];
      try {
        transferPin = pinScopedMaintenance(current.composition, maintenance);
        const pin = transferPin;
        // Do not strand additional affected routes. The first permanent
        // cutover supports exactly one affected service and one provider.
        if (pin && maintenance.slots.length === 1 && maintenance.slots[0] === plan.slotId) {
          detachShutdown = attachScopedShutdown(current.composition, maintenance, pin, async () => {
            stopRetained = true;
            try { await permanentOpening; } catch { /* still retire */ }
            await releasePermanent();
          });
          const holder: { observe?: RetainedServiceObserver } = {};
          const confirmed = () => confirmedScopedRetirement(current.composition, maintenance, pin, moduleId);
          if (detachShutdown) {
            const result = await rehearseScopedTransfer(current.composition, candidate.composition, moduleId,
              maintenance, pin, plan, observe => { holder.observe = observe; }, undefined, undefined, undefined, confirmed);
            if ("reasons" in result) reasons = result.reasons;
            if (result.status === "service-handoff-matched" && holder.observe && pin.valid() && !stopRetained) {
              const identity = candidate.modules.find(row => row.moduleId === moduleId);
              const contribution = candidate.composition.contributions.find(row => row.slotId === plan.slotId && row.moduleId === moduleId);
              if (!identity || !contribution) throw Error("Cutover route identity is missing.");
              const retired = await retireScopedModule(current.composition, maintenance, moduleId, pin);
              if (retired.status !== "refused") {
                source = "terminal";
                owner.terminal = true;
              }
              if (retired.status !== "retired") reasons = [retired.reason];
              else if (confirmed() && !stopRetained) {
                const observe = holder.observe;
                const refuse = (reason: string): ServiceReport => ({ ok: false, slotId: plan.slotId, reason });
                let checkingInput = false;
                removeRoute = installScopedServiceRoute(current.composition, maintenance, pin, plan.slotId,
                  (input): Promise<ServiceReport> => {
                    if (permanentCall || checkingInput) return Promise.resolve(refuse("replacement.route-busy"));
                    if (stopRetained || closing || closed || !confirmed()) return Promise.resolve(refuse("replacement.route-closed"));
                    checkingInput = true;
                    let encoded: ReturnType<typeof encodeAbiJson>;
                    try { encoded = encodeAbiJson(input); }
                    finally { checkingInput = false; }
                    const row = encoded.ok ? cases.get(encoded.json) : undefined;
                    if (!row) return Promise.resolve(refuse("replacement.route-input"));
                    if (stopRetained || closing || closed || !confirmed()) return Promise.resolve(refuse("replacement.route-closed"));
                    const pending = Promise.resolve().then(async (): Promise<ServiceReport> => {
                      try {
                        const observed = await observe(row);
                        if (observed.ok && confirmed()) return { ok: true, slotId: plan.slotId, moduleId,
                          contributionId: contribution.id, output: observed.output,
                          routedRelease: { version: identity.version, artifactDigest: identity.artifactDigest } };
                        stopRetained = true;
                        await close();
                        return refuse(observed.ok ? "replacement.cutover-authority" : observed.reason);
                      } catch (error) {
                        stopRetained = true;
                        await close();
                        throw error;
                      }
                    }).finally(() => { permanentCall = undefined; });
                    permanentCall = pending;
                    return pending;
                  }, false, moduleId);
                if (removeRoute) {
                  keep = true;
                  return { status: "cutover", qualification: result, lease: Object.freeze({
                    slotId: plan.slotId, modules: candidate.modules, release: releasePermanent,
                  }) };
                }
              }
            }
          }
        }
      } finally {
        if (!keep) await close();
      }
      return { status: "not-cutover", source, reasons, candidateAfter: selectedBackend.resourceUsage(), candidateLeaseReleased: true };
    })();
    permanentOpening = opening;
    return opening;
  }

  function cutoverStateful(maintenance: ScopedMaintenance, qualification: unknown, requests: unknown,
    expectedSource: unknown): Promise<PermanentStatefulOpen> {
    const trialPlan = freezeStatefulHandoff(qualification);
    const plan = freezeStatefulHandoff(requests);
    const before = freezeScopedCommitBefore(expectedSource);
    if (plan.slotId !== trialPlan.slotId) throw Error("Stateful cutover requires one qualified slot.");
    if (used || closed || closing) throw Error("Replacement candidate has already been used or discarded.");
    used = true;
    const opening = (async (): Promise<PermanentStatefulOpen> => {
      let keep = false;
      let source: "unchanged" | "terminal" = "unchanged";
      let reasons = ["replacement.cutover-authority"];
      try {
        transferPin = pinScopedMaintenance(current.composition, maintenance);
        const pin = transferPin;
        if (pin && maintenance.slots.length === 1 && maintenance.slots[0] === plan.slotId) {
          detachShutdown = attachScopedShutdown(current.composition, maintenance, pin, async () => {
            stopRetained = true;
            try { await permanentOpening; } catch { /* still retire */ }
            await releasePermanent();
          });
          if (detachShutdown) {
            // Qualify on a separately owned copy of the exact candidate lock;
            // the actual retained replacement starts from the original state.
            replica = await activate(owner.store, selection);
            replicaBackend = backend(replica);
            retireReplica = retirement(owner.store, replica, replicaBackend);
            const trial = await rehearseScopedTransfer(current.composition, replica.composition, moduleId,
              maintenance, pin, undefined, undefined, trialPlan, before);
            await retireReplica();
            if ("reasons" in trial) reasons = trial.reasons;
            if (trial.status === "stateful-handoff-matched" && pin.valid() && !stopRetained) {
              const holder: { observe?: RetainedStatefulObserver; initial?: SaveDocument } = {};
              const confirmed = () => confirmedScopedRetirement(current.composition, maintenance, pin, moduleId);
              const transferred = await rehearseScopedTransfer(current.composition, candidate.composition, moduleId,
                maintenance, pin, undefined, undefined, plan, before, (observe, initial) => { holder.observe = observe; holder.initial = initial; }, confirmed);
              if ("reasons" in transferred) reasons = transferred.reasons;
              if (transferred.status === "scoped-transfer-matched" && holder.observe && holder.initial && pin.valid() && !stopRetained) {
                const identity = candidate.modules.find(row => row.moduleId === moduleId);
                const contribution = candidate.composition.contributions.find(row => row.slotId === plan.slotId && row.moduleId === moduleId);
                const target = before.slices.find(row => row.moduleId === moduleId);
                if (!identity || !contribution || !target) throw Error("Stateful cutover identity is missing.");
                let last: PermanentStatefulCheckpoint = {
                  sequence: 0, release: { version: identity.version, artifactDigest: identity.artifactDigest }, target,
                };
                const checkpoint = (): PermanentStatefulCheckpoint => JSON.parse(JSON.stringify(last)) as PermanentStatefulCheckpoint;
                const retired = await retireScopedModule(current.composition, maintenance, moduleId, pin);
                if (retired.status !== "refused") { source = "terminal"; owner.terminal = true; }
                if (retired.status !== "retired") reasons = [retired.reason];
                else if (confirmed() && !stopRetained) {
                  const journal = createCutoverJournal(owner.store);
                  let record: CutoverJournalRecord = { sequence: 0, modules: candidate.modules, slotId: plan.slotId,
                    checkpoint: last, document: holder.initial };
                  journal.append(record);
                  let recoverable = false;
                  let recoveryUsed = false;
                  let checkingInput = false;
                  const journalMatches = () => canonicalRecovery(readCutoverJournal(owner.store, journal.id, last.sequence)) === canonicalRecovery(record);
                  const extend = (expectedSequence: number, requests: unknown): number => {
                    if (checkingInput || permanentCall || stopRetained || closed || closing || !confirmed() ||
                        expectedSequence !== last.sequence || last.sequence !== plan.cases.length) throw Error("Workload extension refused.");
                    checkingInput = true;
                    try {
                      const continuation = continuationPlan(requests, plan.slotId, last);
                      if (stopRetained || !confirmed() || !journalMatches()) throw Error("Workload extension refused.");
                      plan.cases.push(...continuation.cases);
                      return plan.cases.length;
                    } finally { checkingInput = false; }
                  };
                  const recover = async (expectedSequence: number, requests: unknown): Promise<RecoveredStatefulLease> => {
                    if (!recoverable || recoveryUsed || !closed || owner.pending || !live(current) ||
                        expectedSequence !== last.sequence) throw Error("Recovery continuation refused.");
                    const continuation = continuationPlan(requests, plan.slotId, last);
                    if (recoveryUsed || owner.pending || !live(current)) throw Error("Recovery continuation refused.");
                    const persisted = readCutoverJournal(owner.store, journal.id, expectedSequence);
                    if (canonicalRecovery(persisted) !== canonicalRecovery(record)) throw Error("Recovery journal differs from acknowledged state.");
                    recoveryUsed = true;
                    return recoverStatefulRoute(current, owner, maintenance, moduleId, selection, journal, persisted, continuation);
                  };
                  const observe = holder.observe;
                  const refuse = (reason: string): ServiceReport => ({ ok: false, slotId: plan.slotId, reason });
                  removeRoute = installScopedServiceRoute(current.composition, maintenance, pin, plan.slotId,
                    (input): Promise<ServiceReport> => {
                      if (permanentCall || checkingInput) return Promise.resolve(refuse("replacement.route-busy"));
                      if (stopRetained || closed || closing || !confirmed()) return Promise.resolve(refuse("replacement.route-closed"));
                      const row = plan.cases[last.sequence];
                      if (!row) return Promise.resolve(refuse("replacement.route-exhausted"));
                      checkingInput = true;
                      let encoded: ReturnType<typeof encodeAbiJson>;
                      try { encoded = encodeAbiJson(input); }
                      finally { checkingInput = false; }
                      if (!encoded.ok || encoded.json !== JSON.stringify(row.input)) return Promise.resolve(refuse("replacement.route-input"));
                      if (stopRetained || closed || closing || !confirmed()) return Promise.resolve(refuse("replacement.route-closed"));
                      const pending = Promise.resolve().then(async (): Promise<ServiceReport> => {
                        try {
                          if (!journalMatches()) throw Error("Cutover journal changed.");
                          const observed = await observe(row, before);
                          if (observed.ok && confirmed() && journalMatches()) {
                            // Publish the verified checkpoint before returning
                            // output. No writes to the retired executable.
                            const next = { ...last, sequence: last.sequence + 1, target: observed.target };
                            const persisted: CutoverJournalRecord = { sequence: next.sequence, modules: candidate.modules, slotId: plan.slotId,
                              checkpoint: next, document: observed.document };
                            journal.append(persisted);
                            record = persisted;
                            last = next;
                            return { ok: true, slotId: plan.slotId, moduleId, contributionId: contribution.id,
                              output: observed.output, routedRelease: { ...last.release } };
                          }
                          const canRecover = !observed.ok && confirmed() && !stopRetained && journalMatches();
                          stopRetained = true;
                          await close();
                          recoverable = canRecover;
                          return refuse(observed.ok ? "replacement.cutover-authority" : observed.reason);
                        } catch (error) {
                          stopRetained = true;
                          await close();
                          throw error;
                        }
                      }).finally(() => { permanentCall = undefined; });
                      permanentCall = pending;
                      return pending;
                    }, true, moduleId);
                  if (removeRoute) {
                    keep = true;
                    return { status: "cutover", qualification: trial, lease: Object.freeze({
                      slotId: plan.slotId, modules: candidate.modules, get totalRequests() { return plan.cases.length; },
                      journalId: journal.id, checkpoint, extend, recover, release: releasePermanent,
                    }) };
                  }
                }
              }
            }
          }
        }
      } finally { if (!keep) await close(); }
      return { status: "not-cutover", source, reasons, candidateAfter: selectedBackend.resourceUsage(), candidateLeaseReleased: true };
    })();
    permanentOpening = opening;
    return opening;
  }

  async function releaseStateful(): Promise<RetainedServiceRelease> {
    stopRetained = true;
    const pending = statefulCall;
    if (pending) {
      try { await pending; } catch { /* retry retirement, never repeat the commit */ }
    }
    await close();
    return { candidateAfter: selectedBackend.resourceUsage(), candidateLeaseReleased: true };
  }

  function routeStatefulCommit(maintenance: ScopedMaintenance, input: unknown, expectedSource: unknown, window = false): Promise<RoutedStatefulOpen> {
    const plan = freezeStatefulHandoff(input);
    let before = freezeScopedCommitBefore(expectedSource);
    if (window ? plan.cases.length < 2 : plan.cases.length !== 1) {
      throw Error(window ? "Stateful window requires 2–16 requests." : "Stateful transaction route requires exactly one request.");
    }
    if (used || closed || closing) throw Error("Replacement candidate has already been used or discarded.");
    used = true;
    statefulOpening = (async (): Promise<RoutedStatefulOpen> => {
      let keep = false;
      let reasons = ["replacement.stateful-route-authority"];
      try {
        transferPin = pinScopedMaintenance(current.composition, maintenance);
        const pin = transferPin;
        if (pin) {
          const holder: { observe?: RetainedStatefulObserver } = {};
          const checked = window
            ? await rehearseScopedTransfer(current.composition, candidate.composition, moduleId,
                maintenance, pin, undefined, undefined, plan, before, observe => { holder.observe = observe; })
            : await preflightStatefulRoute(current.composition, candidate.composition, moduleId, maintenance, pin, plan, before);
          const ready = "ok" in checked ? checked.ok : checked.status === "scoped-transfer-matched" && !!holder.observe;
          if (!ready) reasons = "reasons" in checked ? checked.reasons : reasons;
          else if (!stopRetained && pin.valid()) {
            const identity = candidate.modules.find(row => row.moduleId === moduleId);
            const contribution = candidate.composition.contributions.find(row => row.slotId === plan.slotId && row.moduleId === moduleId);
            if (!identity || !contribution) throw Error("Transaction route identity is missing.");
            let index = 0;
            const refuse = (reason: string): ServiceReport => ({ ok: false, slotId: plan.slotId, reason });
            let checkingInput = false;
            removeRoute = installScopedServiceRoute(current.composition, maintenance, pin, plan.slotId,
              (request): Promise<ServiceReport> => {
                if (statefulCall || checkingInput) return Promise.resolve(refuse("replacement.route-busy"));
                if (stopRetained || closed || closing || !pin.valid()) return Promise.resolve(refuse("replacement.route-closed"));
                const row = plan.cases[index];
                if (!row) return Promise.resolve(refuse("replacement.route-exhausted"));
                checkingInput = true;
                let actual: ReturnType<typeof encodeAbiJson>;
                try { actual = encodeAbiJson(request); }
                finally { checkingInput = false; }
                if (!actual.ok || actual.json !== JSON.stringify(row.input)) {
                  return Promise.resolve(refuse("replacement.route-input"));
                }
                // A getter may have released the route while input was encoded.
                if (stopRetained || closed || closing || !pin.valid()) return Promise.resolve(refuse("replacement.route-closed"));
                const pending = Promise.resolve().then(async (): Promise<ServiceReport> => {
                  let continueWindow = false;
                  try {
                    let target: import("../foundations/save.ts").SaveSlice;
                    let output: unknown;
                    if (window) {
                      const observed = await holder.observe!(row, before);
                      if (!observed.ok) return refuse(observed.reason);
                      target = observed.target;
                      output = observed.output;
                    } else {
                      const trial = await rehearseScopedTransfer(current.composition, candidate.composition,
                        moduleId, maintenance, pin, undefined, undefined, plan, before);
                      if (trial.status !== "stateful-handoff-matched") {
                        return refuse("reasons" in trial ? trial.reasons[0] ?? "replacement.stateful-trial" : "replacement.stateful-trial");
                      }
                      target = trial.finalTarget;
                      output = trial.finalOutput;
                    }
                    // The final request preserves R9's retire-before-write
                    // rule. Intermediate window requests keep only the private
                    // candidate alive; every acknowledgement is source-verified.
                    const last = index + 1 === plan.cases.length;
                    if (last) await retire();
                    const commit = await commitPinnedScopedTarget(current.composition, maintenance, pin, before, target);
                    if (commit.status !== "committed") return { ...refuse(commit.reason), stateCommit: commit.status };
                    before = commit.checkpoint;
                    index += 1;
                    continueWindow = window && !last;
                    return { ok: true, slotId: plan.slotId, moduleId, contributionId: contribution.id,
                      output, stateCommit: "committed",
                      routedRelease: { version: identity.version, artifactDigest: identity.artifactDigest } };
                  } finally {
                    if (!continueWindow) {
                      stopRetained = true;
                      await close();
                    }
                  }
                }).finally(() => { statefulCall = undefined; });
                statefulCall = pending;
                return pending;
              }, true);
            if (removeRoute) {
              keep = true;
              return { status: "armed", lease: Object.freeze({
                slotId: plan.slotId, modules: candidate.modules, totalRequests: plan.cases.length, release: releaseStateful,
              }) };
            }
          }
        }
      } finally {
        if (!keep) await close();
      }
      return { status: "not-armed", reasons, candidateAfter: selectedBackend.resourceUsage(), candidateLeaseReleased: true };
    })();
    return statefulOpening;
  }

  return Object.freeze({
    modules: candidate.modules,
    rehearse(checkpoint: CaptureReport): Promise<LockedReplacementReport> {
      return run(checkpoint);
    },
    compare(checkpoint: CaptureReport, plan: unknown): Promise<LockedReplacementReport> {
      const frozen = freezeTrial(plan, checkpoint);
      return run(frozen.checkpoint, frozen);
    },
    migrate(checkpoint: CaptureReport, plan: unknown): Promise<LockedReplacementReport> {
      return run(checkpoint, undefined, { plan });
    },
    rehearseScoped(maintenance: ScopedMaintenance): Promise<LockedReplacementReport> {
      return run(undefined, undefined, undefined, maintenance);
    },
    rehearseServiceHandoff(maintenance: ScopedMaintenance, plan: unknown): Promise<LockedReplacementReport> {
      const frozen = freezeServiceHandoff(plan);
      return run(undefined, undefined, undefined, maintenance, frozen);
    },
    rehearseStatefulHandoff(maintenance: ScopedMaintenance, plan: unknown): Promise<LockedReplacementReport> {
      const frozen = freezeStatefulHandoff(plan);
      return run(undefined, undefined, undefined, maintenance, undefined, frozen);
    },
    commitStatefulHandoff(maintenance: ScopedMaintenance, plan: unknown, expectedSource: unknown): Promise<LockedReplacementReport> {
      const frozen = freezeStatefulHandoff(plan);
      const before = freezeScopedCommitBefore(expectedSource);
      return run(undefined, undefined, undefined, maintenance, undefined, frozen, before);
    },
    retainServiceHandoff: retainService,
    async routeServiceHandoff(maintenance: ScopedMaintenance, qualification: unknown, requests: unknown): Promise<RoutedServiceOpen> {
      const opened = await retainService(maintenance, qualification, requests, true);
      if (opened.status !== "retained") return opened;
      const { slotId, modules, totalRequests, release } = opened.lease;
      return { status: "routed", qualification: opened.qualification,
        lease: Object.freeze({ slotId, modules, totalRequests, release }) };
    },
    routeStatefulCommit: (maintenance: ScopedMaintenance, plan: unknown, expectedSource: unknown) =>
      routeStatefulCommit(maintenance, plan, expectedSource),
    routeStatefulWindow: (maintenance: ScopedMaintenance, plan: unknown, expectedSource: unknown) =>
      routeStatefulCommit(maintenance, plan, expectedSource, true),
    cutoverService,
    cutoverStateful,
    async discard(): Promise<void> {
      if (permanentOpening) {
        stopRetained = true;
        try { await permanentOpening; } catch { /* retry retirement below */ }
        await releasePermanent();
        return;
      }
      if (statefulOpening) {
        stopRetained = true;
        try { await statefulOpening; } catch { /* retry retirement below */ }
        await releaseStateful();
        return;
      }
      if (retaining) {
        stopRetained = true;
        try { await retaining; } catch { /* retry retirement below */ }
        await releaseRetained();
        return;
      }
      if (rehearsal) {
        try { await rehearsal; } catch { /* cleanup is retried below, not treated as a match */ }
      }
      await close();
    },
  });
}

/** Verified per-activation retirement; retries never erase lifecycle errors. */
function retirement(store: string, activation: ProjectActivation, selected: WasmBackend): () => Promise<void> {
  const lease = join(store, ".cgp-store.composition-leases", activation.leaseId + ".json");
  let shutdownReportedError = false;
  let done = false;
  return async () => {
    if (done) return;
    const stopped = await activation.shutdown();
    const usage = selected.resourceUsage();
    shutdownReportedError ||= stopped.diagnostics.some(row => row.severity === "error");
    if (shutdownReportedError || selected.openSessions() !== 0 || usage.guests !== 0 ||
        usage.memoryBytes !== 0 || usage.binaryBytes !== 0 || existsSync(lease)) {
      throw Error("Replacement activation cleanup was not verified.");
    }
    done = true;
  };
}
