import type { HookCall } from "./backend.ts";
import type { CompositionResult, LifecycleContext } from "./host.ts";
import { FOUNDATIONS_API, backendOf, invokeAdmittedHook, moduleImplementation, moduleMemory, runExclusive } from "./host.ts";
import { inSaveZone, runInSaveZone } from "./save-zone.ts";
import { parseSemVer } from "./semver.ts";
import { admitScopedCapture, admitScopedOperation, type ScopedMaintenance, type ScopedMaintenancePin } from "./scoped-maintenance.ts";
import { encodeAbiJson } from "./abi.ts";

/**
 * A save document is a list of JSON slices. Each slice belongs to one module.
 * The host does not read the payload. It only checks that the Foundations API
 * major matches, and that the slice major matches the version the module declares.
 * Object keys are sorted. Array order is kept. Key order is not part of the save.
 */

export type SaveSlice = {
  moduleId: string;
  version: string;
  payload: unknown;
};

export type SaveDocument = {
  foundationsApi: string;
  profileName: string;
  fingerprint: string;
  slices: SaveSlice[];
};

export type SaveNotice = {
  severity: "error" | "warning";
  code: string;
  message: string;
  moduleId?: string;
};

export type CaptureReport = {
  ok: boolean;
  document: SaveDocument;
  notices: SaveNotice[];
};

/** A scoped checkpoint is intentionally not a full SaveDocument. */
export type ScopedCheckpoint = {
  kind: "scoped-checkpoint/1";
  foundationsApi: string;
  profileName: string;
  fingerprint: string;
  modules: string[];
  slices: SaveSlice[];
};
export type ScopedCheckpointReport =
  | { status: "captured"; checkpoint: ScopedCheckpoint; notices: [] }
  | { status: "refused" | "failed"; notices: SaveNotice[] };

/** Internal source state-write result; unresolved requires retirement, not resume. */
export type ScopedTargetCommitReport =
  | { status: "committed"; checkpoint: ScopedCheckpoint }
  | { status: "rolled-back"; checkpoint: ScopedCheckpoint; reason: string }
  | { status: "refused" | "unresolved"; reason: string };

export type RestoreReport = {
  ok: boolean;
  applied: string[];
  notices: SaveNotice[];
};

const DOCUMENT_KEYS = new Set(["foundationsApi", "profileName", "fingerprint", "slices"]);
const SLICE_KEYS = new Set(["moduleId", "version", "payload"]);

function notice(severity: SaveNotice["severity"], code: string, message: string, moduleId?: string): SaveNotice {
  return { severity, code, message, moduleId };
}

function emptyDocument(result: CompositionResult): SaveDocument {
  return {
    foundationsApi: result.foundationsApi,
    profileName: result.profileName,
    fingerprint: result.fingerprint,
    slices: [],
  };
}

function blocked(result: CompositionResult): string | undefined {
  if (result.quiesced) return "Runtime has shut down.";
  if (!result.runtimeActive) return "Runtime is not active.";
  return undefined;
}

const REENTER = "A save cannot start inside the hook that called it.";

function life(result: CompositionResult, moduleId: string): LifecycleContext {
  return {
    moduleId,
    ownedSlot(slotId) {
      const slot = result.slots.find((item) => item.slotId === slotId);
      if (!slot || slot.ownerId !== moduleId) return undefined;
      return result.contributions.filter((item) => item.slotId === slotId);
    },
    kept: () => moduleMemory(result, moduleId),
  };
}

function jsonClone(value: unknown): { ok: true; value: unknown } | { ok: false } {
  if (value === undefined) return { ok: false };
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return { ok: false };
    const stable = JSON.stringify(sortKeys(JSON.parse(encoded) as unknown));
    return { ok: true, value: JSON.parse(stable) as unknown };
  } catch {
    return { ok: false };
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      Object.defineProperty(sorted, key, {
        value: sortKeys(record[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sorted;
  }
  return value;
}

function sameMajor(left: string, right: string): boolean {
  const a = parseSemVer(left);
  const b = parseSemVer(right);
  return a !== null && b !== null && a.major === b.major;
}

export function captureSave(result: CompositionResult): Promise<CaptureReport> {
  if (inSaveZone(result)) {
    return Promise.resolve({
      ok: false,
      document: emptyDocument(result),
      notices: [notice("error", "save.reentrant", REENTER)],
    });
  }
  const release = admitScopedOperation(result);
  if (!release) return Promise.resolve({
    ok: false, document: emptyDocument(result),
    notices: [notice("error", "save.maintenance", "Save refused during scoped maintenance.")],
  });
  return runExclusive(result, () => captureBody(result), "capture").finally(release);
}

/**
 * Capture only the declared state of a drained, currently held fence.
 * No restore or handoff authority is granted. Unaffected routes remain admitted.
 * The owner must preserve graph identity and ensure export hooks are read-only.
 */
export function captureScopedCheckpoint(
  result: CompositionResult, maintenance: ScopedMaintenance,
): Promise<ScopedCheckpointReport> {
  return captureScoped(result, maintenance);
}

/** Internal exact-pin capture; no caller-selected module subset. */
export function capturePinnedScopedCheckpoint(
  result: CompositionResult, maintenance: ScopedMaintenance, pin: ScopedMaintenancePin,
): Promise<ScopedCheckpointReport> {
  return captureScoped(result, maintenance, pin);
}

async function captureScoped(
  result: CompositionResult, maintenance: ScopedMaintenance, pin?: ScopedMaintenancePin,
): Promise<ScopedCheckpointReport> {
  const lease = admitScopedCapture(result, maintenance, pin);
  if (!lease) return { status: "refused", notices: [
    notice("error", "save.maintenance", "Scoped capture requires this composition's held, drained and unchanged fence."),
  ] };
  const invalid = () => notice("error", "save.maintenance", "Scoped capture lost its maintenance boundary.");
  try {
    return await runExclusive(result, async (): Promise<ScopedCheckpointReport> => {
      if (!lease.valid()) return { status: "failed", notices: [invalid()] };
      const captured = await captureBody(result, lease);
      if (!lease.valid()) return { status: "failed", notices: [...captured.notices, invalid()] };
      if (!captured.ok || captured.notices.length !== 0) return { status: "failed", notices: captured.notices };
      const actual = captured.document.slices;
      if (actual.length !== lease.expected.length ||
          lease.expected.some(row => actual.filter(slice =>
            slice.moduleId === row.moduleId && slice.version === row.version).length !== 1)) {
        return { status: "failed", notices: [notice("error", "save.maintenance", "Scoped capture slice coverage differs.")] };
      }
      const checkpoint: ScopedCheckpoint = {
        kind: "scoped-checkpoint/1",
        ...captured.document,
        modules: [...lease.modules].sort(),
      };
      const encoded = encodeAbiJson(checkpoint);
      if (!encoded.ok || new TextEncoder().encode(encoded.json).byteLength > 256 * 1024) {
        return { status: "failed", notices: [notice("error", "save.maintenance", "Scoped checkpoint exceeds bounded JSON contract.")] };
      }
      return { status: "captured", checkpoint, notices: [] };
    }, "capture");
  } catch {
    return { status: "failed", notices: [notice("error", "save.maintenance", "Scoped capture did not complete.")] };
  } finally { lease.release(); }
}

/** Freeze an independently supplied precondition before admission. Actual scope
 * and identity are compared against an authentic checkpoint before writing. */
export function freezeScopedCommitBefore(input: unknown): ScopedCheckpoint {
  const encoded = encodeAbiJson(input);
  if (!encoded.ok || new TextEncoder().encode(encoded.json).byteLength > 256 * 1024) {
    throw Error("Scoped commit requires a bounded source checkpoint.");
  }
  const value: unknown = JSON.parse(encoded.json);
  const exact = (row: unknown, keys: string[]): row is Record<string, unknown> =>
    row !== null && typeof row === "object" && !Array.isArray(row) &&
    Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key));
  if (!exact(value, ["kind", "foundationsApi", "profileName", "fingerprint", "modules", "slices"]) ||
      value.kind !== "scoped-checkpoint/1" || typeof value.foundationsApi !== "string" ||
      typeof value.profileName !== "string" || typeof value.fingerprint !== "string" ||
      !Array.isArray(value.modules) || !value.modules.every(id => typeof id === "string") ||
      !Array.isArray(value.slices) || !value.slices.every(row =>
        exact(row, ["moduleId", "version", "payload"]) &&
        typeof row.moduleId === "string" && typeof row.version === "string")) {
    throw Error("Scoped commit requires an exact source checkpoint.");
  }
  return value as ScopedCheckpoint;
}

function sameCheckpoint(a: ScopedCheckpoint, b: ScopedCheckpoint): boolean {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

/** Private host primitive. The adapter supplies a retired, qualified candidate's
 * matching target slice and independent source checkpoint. No general public
 * restore admission, arbitrary module subset, or route installation. */
export async function commitPinnedScopedTarget(
  result: CompositionResult, maintenance: ScopedMaintenance, pin: ScopedMaintenancePin,
  expectedBefore: ScopedCheckpoint, next: SaveSlice,
): Promise<ScopedTargetCommitReport> {
  const refuse = (reason: string): ScopedTargetCommitReport => ({ status: "refused", reason });
  let before: ScopedCheckpoint;
  let target: SaveSlice;
  try {
    before = freezeScopedCommitBefore(expectedBefore);
    const encoded = encodeAbiJson(next);
    if (!encoded.ok || new TextEncoder().encode(encoded.json).byteLength > 256 * 1024) return refuse("commit.target");
    target = JSON.parse(encoded.json) as SaveSlice;
    if (!target || Object.keys(target).sort().join(",") !== "moduleId,payload,version" ||
        typeof target.moduleId !== "string" || typeof target.version !== "string") return refuse("commit.target");
  } catch { return refuse("commit.plan"); }
  if (!pin.valid()) return refuse("commit.authority");
  const lease = admitScopedCapture(result, maintenance, pin);
  if (!lease) return refuse("commit.authority");
  let attempted = false;
  const unresolved = (reason: string): ScopedTargetCommitReport => {
    lease.markUnresolved();
    return { status: "unresolved", reason };
  };
  try {
    return await runExclusive(result, async (): Promise<ScopedTargetCommitReport> => {
      const observe = async (): Promise<ScopedCheckpoint | undefined> => {
        if (!lease.valid()) return undefined;
        const captured = await captureBody(result, lease);
        if (!lease.valid() || !captured.ok || captured.notices.length ||
            captured.document.slices.length !== lease.expected.length ||
            lease.expected.some(row => captured.document.slices.filter(slice =>
              slice.moduleId === row.moduleId && slice.version === row.version).length !== 1)) return undefined;
        try { return freezeScopedCommitBefore({ kind: "scoped-checkpoint/1",
          ...captured.document, modules: [...lease.modules].sort() }); }
        catch { return undefined; }
      };
      const actual = await observe();
      if (!actual || !sameCheckpoint(actual, before)) return refuse("commit.precondition");
      const prior = actual.slices.find(row => row.moduleId === target.moduleId);
      if (!prior || prior.version !== target.version ||
          JSON.stringify(sortKeys(prior.payload)) === JSON.stringify(sortKeys(target.payload))) return refuse("commit.target");
      const implementation = moduleImplementation(result, target.moduleId);
      if (!backendOf(result).hasHook(implementation, "importState")) return refuse("commit.no-import");
      const expectedAfter: ScopedCheckpoint = { ...actual,
        slices: actual.slices.map(row => row.moduleId === target.moduleId ? target : row) };
      try { freezeScopedCommitBefore(expectedAfter); } catch { return refuse("commit.target"); }
      const write = async (payload: unknown): Promise<boolean> => {
        if (!lease.valid()) return false;
        try {
          const imported = await runInSaveZone(result, () => invokeAdmittedHook(result, {
            moduleId: target.moduleId, hook: "importState", implementation: implementation as HookCall["implementation"],
            args: [life(result, target.moduleId), JSON.parse(JSON.stringify(payload))],
          }));
          return imported.ok && lease.valid();
        } catch { return false; }
      };
      if (!lease.valid()) return refuse("commit.authority");
      attempted = true;
      const written = await write(target.payload);
      const after = written ? await observe() : undefined;
      if (after && sameCheckpoint(after, expectedAfter)) return { status: "committed", checkpoint: after };
      // Compensate only the attempted target, then verify the whole affected
      // checkpoint. Never import an unrelated slice to manufacture a match.
      const restored = await write(prior.payload);
      const recovered = restored ? await observe() : undefined;
      if (recovered && sameCheckpoint(recovered, actual)) {
        return { status: "rolled-back", checkpoint: recovered, reason: "commit.write-unverified" };
      }
      return unresolved("commit.recovery-unverified");
    }, "restore");
  } catch {
    return attempted ? unresolved("commit.recovery-unverified") : refuse("commit.precondition");
  } finally { lease.release(); }
}

async function captureBody(
  result: CompositionResult, scope?: { modules: ReadonlySet<string>; valid: () => boolean },
): Promise<CaptureReport> {
  const reason = blocked(result);
  const document = emptyDocument(result);
  if (reason) return { ok: false, document, notices: [notice("error", "save.inactive", reason)] };

  const notices: SaveNotice[] = [];
  for (const moduleId of result.order) {
    if (scope && !scope.valid()) return { ok: false, document, notices: [
      ...notices, notice("error", "save.maintenance", "Scoped capture boundary changed."),
    ] };
    if (scope && !scope.modules.has(moduleId)) continue;
    const module = result.modules.find((item) => item.moduleId === moduleId);
    const version = module?.save?.version;
    if (!module || module.status !== "active" || !version) continue;
    const implementation = moduleImplementation(result, moduleId);
    if (!backendOf(result).hasHook(implementation, "exportState")) {
      notices.push(
        notice(
          "error",
          "save.no-export",
          `Module "${moduleId}" declares save ${version} but has no exportState.`,
          moduleId,
        ),
      );
      continue;
    }
    let payload: unknown;
    const exported = await runInSaveZone(result, () =>
      invokeAdmittedHook(result, {
        moduleId,
        hook: "exportState",
        implementation: implementation as HookCall["implementation"],
        args: [life(result, moduleId)],
      }),
    );
    if (!exported.ok) {
      const message = exported.error instanceof Error ? exported.error.message : "exportState threw a non-error value.";
      notices.push(notice("error", "save.threw", message, moduleId));
      continue;
    }
    payload = exported.value;
    if (scope) {
      const encoded = encodeAbiJson(payload);
      if (!encoded.ok || new TextEncoder().encode(encoded.json).byteLength > 256 * 1024) {
        notices.push(notice("error", "save.not-json", "Scoped slice is not bounded JSON.", moduleId));
        continue;
      }
      payload = JSON.parse(encoded.json) as unknown;
    }
    const cloned = jsonClone(payload);
    if (!cloned.ok) {
      notices.push(
        notice("error", "save.not-json", `Module "${moduleId}" returned a value that is not JSON.`, moduleId),
      );
      continue;
    }
    document.slices.push({ moduleId, version, payload: cloned.value });
  }
  return { ok: notices.every((item) => item.severity !== "error"), document, notices };
}

export function restoreSave(result: CompositionResult, document: unknown): Promise<RestoreReport> {
  if (inSaveZone(result)) {
    return Promise.resolve({
      ok: false,
      applied: [],
      notices: [notice("error", "save.reentrant", REENTER)],
    });
  }
  const release = admitScopedOperation(result);
  if (!release) return Promise.resolve({
    ok: false, applied: [],
    notices: [notice("error", "save.maintenance", "Restore refused during scoped maintenance.")],
  });
  return runExclusive(result, () => restoreBody(result, document), "restore").finally(release);
}

async function restoreBody(result: CompositionResult, document: unknown): Promise<RestoreReport> {
  const reason = blocked(result);
  if (reason) return { ok: false, applied: [], notices: [notice("error", "save.inactive", reason)] };
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    return { ok: false, applied: [], notices: [notice("error", "save.document", "Save document is not an object.")] };
  }
  const record = document as Record<string, unknown>;
  const notices: SaveNotice[] = [];
  for (const key of Object.keys(record)) {
    if (!DOCUMENT_KEYS.has(key)) {
      notices.push(notice("error", "save.document", `Unknown save document field "${key}".`));
    }
  }
  if (notices.some((item) => item.severity === "error")) return { ok: false, applied: [], notices };

  const api = typeof record.foundationsApi === "string" ? record.foundationsApi : "";
  if (!sameMajor(api, FOUNDATIONS_API)) {
    return {
      ok: false,
      applied: [],
      notices: [
        notice(
          "error",
          "save.api",
          `Foundations API ${api || "missing"} cannot be restored onto host ${FOUNDATIONS_API}.`,
        ),
      ],
    };
  }
  if (typeof record.profileName === "string" && record.profileName !== result.profileName) {
    notices.push(
      notice(
        "warning",
        "save.profile",
        `Document was captured from profile "${record.profileName}". This runtime is "${result.profileName}".`,
      ),
    );
  }
  if (typeof record.fingerprint === "string" && record.fingerprint !== result.fingerprint) {
    notices.push(
      notice(
        "warning",
        "save.fingerprint",
        "Document fingerprint does not match this composition. Slices are still matched by module id.",
      ),
    );
  }
  if (!Array.isArray(record.slices)) {
    return { ok: false, applied: [], notices: [notice("error", "save.document", "Save document slices must be an array.")] };
  }

  const slices: SaveSlice[] = [];
  for (const item of record.slices) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      notices.push(notice("error", "save.document", "A save slice is not an object."));
      continue;
    }
    const row = item as Record<string, unknown>;
    const unknown = Object.keys(row).filter((key) => !SLICE_KEYS.has(key));
    if (unknown.length > 0) {
      notices.push(notice("error", "save.document", `Unknown save slice field "${unknown[0]}".`));
      continue;
    }
    if (typeof row.moduleId !== "string" || typeof row.version !== "string" || !("payload" in row)) {
      notices.push(notice("error", "save.document", "A save slice needs moduleId, version, and payload."));
      continue;
    }
    const cloned = jsonClone(row.payload);
    if (!cloned.ok) {
      notices.push(
        notice("error", "save.not-json", `Slice for "${row.moduleId}" has a payload that is not JSON.`, row.moduleId),
      );
      continue;
    }
    slices.push({ moduleId: row.moduleId, version: row.version, payload: cloned.value });
  }

  const counts = new Map<string, number>();
  for (const slice of slices) counts.set(slice.moduleId, (counts.get(slice.moduleId) ?? 0) + 1);
  const byId = new Map<string, SaveSlice>();
  for (const slice of slices) {
    if ((counts.get(slice.moduleId) ?? 0) === 1) byId.set(slice.moduleId, slice);
  }
  const planned: Array<{ moduleId: string; payload: unknown; implementation: HookCall["implementation"] }> = [];
  for (const moduleId of result.order) {
    const module = result.modules.find((item) => item.moduleId === moduleId);
    if (!module || module.status !== "active" || !module.save) continue;
    if ((counts.get(moduleId) ?? 0) > 1) {
      notices.push(
        notice(
          "error",
          "save.duplicate",
          `Save document has more than one slice for "${moduleId}". The host will not pick one.`,
          moduleId,
        ),
      );
      continue;
    }
    const slice = byId.get(moduleId);
    if (!slice) {
      notices.push(
        notice(
          "warning",
          "save.absent",
          `Module "${moduleId}" has no saved slice. Its current state was left in place.`,
          moduleId,
        ),
      );
      continue;
    }
    if (!sameMajor(slice.version, module.save.version)) {
      notices.push(
        notice(
          "error",
          "save.incompatible",
          `Slice for "${moduleId}" is save version ${slice.version}, which is not the same major as ${module.save.version}.`,
          moduleId,
        ),
      );
      continue;
    }
    const implementation = moduleImplementation(result, moduleId);
    if (!backendOf(result).hasHook(implementation, "importState")) {
      notices.push(
        notice("error", "save.no-import", `Module "${moduleId}" declares a save but has no importState.`, moduleId),
      );
      continue;
    }
    planned.push({
      moduleId,
      payload: slice.payload,
      implementation: implementation as HookCall["implementation"],
    });
  }

  for (const slice of slices) {
    const module = result.modules.find((item) => item.moduleId === slice.moduleId);
    if (!module || module.status !== "active") {
      notices.push(
        notice(
          "warning",
          "save.orphan",
          `Slice for "${slice.moduleId}" names a module that is not active. It was left unread.`,
          slice.moduleId,
        ),
      );
    }
  }


  // A rejected plan must not run export or import hooks for its valid subset.
  if (notices.some(item => item.severity === "error")) return { ok: false, applied: [], notices };

  const prior = new Map<string, unknown>();
  let halted = false;
  for (const item of planned) {
    const exported = await runInSaveZone(result, () =>
      invokeAdmittedHook(result, {
        moduleId: item.moduleId,
        hook: "exportState",
        implementation: item.implementation,
        args: [life(result, item.moduleId)],
      }),
    );
    if (!exported.ok) {
      const message = exported.error instanceof Error ? exported.error.message : "exportState threw a non-error value.";
      notices.push(notice("error", "save.threw", message, item.moduleId));
      halted = true;
      break;
    }
    const cloned = jsonClone(exported.value);
    if (!cloned.ok) {
      notices.push(
        notice("error", "save.not-json", `Module "${item.moduleId}" returned a value that is not JSON.`, item.moduleId),
      );
      halted = true;
      break;
    }
    prior.set(item.moduleId, cloned.value);
  }

  const applied: string[] = [];
  if (!halted) {
    for (const item of planned) {
      const imported = await runInSaveZone(result, () =>
        invokeAdmittedHook(result, {
          moduleId: item.moduleId,
          hook: "importState",
          implementation: item.implementation,
          args: [life(result, item.moduleId), item.payload],
        }),
      );
      if (!imported.ok) {
        const message = imported.error instanceof Error ? imported.error.message : "importState threw a non-error value.";
        notices.push(notice("error", "save.threw", message, item.moduleId));
        const attempted = [...applied, item.moduleId].reverse();
        const returned: string[] = [];
        for (const moduleId of attempted) {
          const previous = prior.get(moduleId);
          const owner = planned.find((entry) => entry.moduleId === moduleId);
          const back = await runInSaveZone(result, () =>
            invokeAdmittedHook(result, {
              moduleId,
              hook: "importState",
              implementation: owner?.implementation,
              args: [life(result, moduleId), previous],
            }),
          );
          if (!back.ok) {
            const rollbackMessage = back.error instanceof Error ? back.error.message : "importState threw a non-error value.";
            notices.push(notice("error", "save.rollback", rollbackMessage, moduleId));
            continue;
          }
          returned.push(moduleId);
        }
        // Verify only after all compensating writes have completed. A hook
        // returning normally does not establish that it restored its state.
        const rolled: string[] = [];
        for (const moduleId of returned) {
          const owner = planned.find(entry => entry.moduleId === moduleId)!;
          const observed = await runInSaveZone(result, () =>
            invokeAdmittedHook(result, {
              moduleId, hook: "exportState", implementation: owner.implementation,
              args: [life(result, moduleId)],
            }),
          );
          const cloned = observed.ok ? jsonClone(observed.value) : { ok: false as const };
          if (!cloned.ok || JSON.stringify(cloned.value) !== JSON.stringify(prior.get(moduleId))) {
            notices.push(notice("error", "save.rollback", "Rollback state could not be verified against the prior slice.", moduleId));
            continue;
          }
          rolled.push(moduleId);
        }
        if (rolled.length > 0) {
          notices.push(
            notice("error", "save.rolled-back", `Restore stopped. Slices put back and verified: ${rolled.join(", ")}.`, item.moduleId),
          );
        }
        applied.length = 0;
        break;
      }
      applied.push(item.moduleId);
    }
  }


  return { ok: notices.every((item) => item.severity !== "error"), applied, notices };
}
