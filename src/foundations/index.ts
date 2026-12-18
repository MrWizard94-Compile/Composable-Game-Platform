export {
  EXECUTION_TRUST,
  FOUNDATIONS_API,
  MAX_SLOT_DEPTH,
  PLATFORM_OWNER,
  PLATFORM_SLOTS,
  backendOf,
  compose,
  contributionsFor,
  moduleStatus,
  sessionOf,
} from "./host.ts";
export type {
  ComposeOptions,
  CompositionResult,
  ContributionRecord,
  ExecutionSession,
  ExecutionTrust,
  LifecycleContext,
  ModuleImplementation,
  ModulePackage,
  ModuleStatus,
  RegisterContext,
  ResolvedDependency,
  ResolvedModule,
  ResolvedSlot,
  ShutdownReport,
  SlotStatus,
} from "./host.ts";
export { callService, publish, runPipeline } from "./dispatch.ts";
export type {
  DispatchCode,
  PipelineReport,
  PipelineStage,
  PublishDelivery,
  PublishReport,
  ServiceReport,
} from "./dispatch.ts";
export { captureSave, captureScopedCheckpoint, restoreSave } from "./save.ts";
export type { CaptureReport, RestoreReport, SaveDocument, SaveNotice, SaveSlice, ScopedCheckpoint, ScopedCheckpointReport } from "./save.ts";
export { validateManifest } from "./manifest.ts";
export type { ModuleManifest, SaveDecl } from "./manifest.ts";
export { SLOT_KIND_SUMMARY, SLOT_KINDS, isCallablePayload, slotRequiresCallable } from "./slots.ts";
export type { SlotKind } from "./slots.ts";
export { satisfies, parseSemVer, parseContractRef, contractRefMatches, isValidRange } from "./semver.ts";
export { resolveProfile, unresolvedProfile, validateProfile } from "./profile.ts";
export type { CompositionProfile, ProfileModule, ProfileResolve, ProfileValidation } from "./profile.ts";
export {
  CLOSED_POLICY,
  IN_PROCESS_POLICY,
  inProcessBackend,
  policyConflict,
} from "./backend.ts";
export type { ExecutionBackend, ExecutionPolicy, HostGrant, PayloadResult } from "./backend.ts";
export { createWasmBackend, inspectWasm } from "./wasm-backend.ts";
export type { HostBudget, LogBudget } from "./wasm-backend.ts";
export { createCrossBackend, CROSS_POLICY } from "./cross-backend.ts";
export { ABI_HOOK, ABI_ID, encodeAbiJson, isAbiHandle } from "./abi.ts";
export type { AbiHandle } from "./abi.ts";
export type { Diagnostic, PhaseName, PhaseRecord } from "./diagnostics.ts";

export { analyzeModuleImpact } from "./impact.ts";
export type { ImpactEdge, ModuleImpactReport } from "./impact.ts";

export { reviewReplacement, rehearseReplacement } from "./replacement.ts";
export type { ReplacementReview, ReplacementRehearsal } from "./replacement.ts";

export { beginScopedMaintenance } from "./scoped-maintenance.ts";
export type { ScopedMaintenance, ScopedDrainReport } from "./scoped-maintenance.ts";
export { replayLatest, replayLive, replayOrdered, type EventRevision } from "./event-replay.ts";
