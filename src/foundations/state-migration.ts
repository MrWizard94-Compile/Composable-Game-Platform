import { encodeAbiJson } from "./abi.ts";
import { compareSemVer, formatSemVer, parseSemVer } from "./semver.ts";
import type { SaveDocument } from "./save.ts";

export type StateMigrationPlan = {
  fromSchema: string;
  toSchema: string;
  /** Simultaneous, lossless top-level field renames, not a general script. */
  renames: { from: string; to: string }[];
  /** Independent expected target payload, supplied by the host caller. */
  expectedPayload: unknown;
};
export type MigrationEvidence = {
  fromSchema: string;
  toSchema: string;
  renamedFields: number;
};
const MAX_BYTES = 256 * 1024;
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function safeField(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    !["__proto__", "constructor", "prototype"].includes(value);
}
function forward(from: string, to: string): boolean {
  const a = parseSemVer(from), b = parseSemVer(to);
  return a !== null && b !== null && Object.values(a).every(Number.isSafeInteger) &&
    Object.values(b).every(Number.isSafeInteger) && formatSemVer(a) === from &&
    formatSemVer(b) === to && compareSemVer(a, b) < 0;
}
function json(value: unknown): string {
  const encoded = encodeAbiJson(value);
  if (!encoded.ok || new TextEncoder().encode(encoded.json).byteLength > MAX_BYTES) {
    throw Error("Migration requires bounded JSON.");
  }
  return encoded.json;
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, row: unknown) =>
    record(row) ? Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])) : row);
}

/** Freeze caller-owned data before a candidate hook or asynchronous operation. */
export function freezeMigration(input: unknown): StateMigrationPlan {
  const plan: unknown = JSON.parse(json(input));
  if (!record(plan) || !exact(plan, ["fromSchema", "toSchema", "renames", "expectedPayload"]) ||
      typeof plan.fromSchema !== "string" || typeof plan.toSchema !== "string" ||
      !forward(plan.fromSchema, plan.toSchema) ||
      !Array.isArray(plan.renames) || plan.renames.length < 1 || plan.renames.length > 16 ||
      !record(plan.expectedPayload)) throw Error("Migration requires an exact forward schema pair and 1–16 field renames.");
  const sources = new Set<string>(), targets = new Set<string>();
  for (const row of plan.renames) {
    if (!record(row) || !exact(row, ["from", "to"]) || !safeField(row.from) || !safeField(row.to) ||
        row.from === row.to || sources.has(row.from) || targets.has(row.to)) {
      throw Error("Migration field rename is invalid or duplicated.");
    }
    sources.add(row.from);
    targets.add(row.to);
  }
  if ([...targets].some(key => sources.has(key))) throw Error("Migration does not allow overlapping rename paths.");
  return plan as StateMigrationPlan;
}

/** Deterministic lossless transform of only the selected declared slice.
 * Source completeness and composition identity are checked by replacement.ts.
 * No executable migrator, guest callback, path traversal or ambient authority.
 */
export function migrateCheckpoint(
  input: SaveDocument, moduleId: string, planInput: unknown,
): SaveDocument {
  const plan = freezeMigration(planInput);
  const document = JSON.parse(json(input)) as SaveDocument;
  const matches = document.slices.filter(row => row.moduleId === moduleId);
  if (matches.length !== 1 || matches[0]!.version !== plan.fromSchema) {
    throw Error("Migration source slice or schema differs.");
  }
  const slice = matches[0]!;
  if (!record(slice.payload)) throw Error("Migration requires a top-level JSON object.");
  const payload = slice.payload;
  const renames = new Map(plan.renames.map(row => [row.from, row.to]));
  for (const [from, to] of renames) {
    if (!Object.hasOwn(payload, from) || Object.hasOwn(payload, to)) {
      throw Error("Migration source field missing or destination collision.");
    }
  }
  const migrated = Object.fromEntries(Object.entries(payload).map(([key, value]) => [renames.get(key) ?? key, value]));
  if (canonical(migrated) !== canonical(plan.expectedPayload)) throw Error("Migration independent expectation differs.");
  slice.version = plan.toSchema;
  slice.payload = migrated;
  // The complete result, not just the plan, stays within the explicit budget.
  return JSON.parse(json(document)) as SaveDocument;
}
