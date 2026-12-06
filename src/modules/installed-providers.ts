/**
 * Discovers authoring providers from verified manifest records.
 * This module does not import package code and does not read the bundled catalog.
 */
import { isModuleId } from "../foundations/manifest.ts";
import { providerChoices, type ManifestLike, type ModuleSurface, type ProviderChoice, type SurfaceAction, type SurfaceComponent, type SurfaceField } from "./provider-select.ts";

export type DiscoveredProvider = ProviderChoice & { surface?: ModuleSurface };

export function manifestDiscoveryRecord(value: unknown): { manifest: ManifestLike; surface?: ModuleSurface } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as { moduleId?: unknown; name?: unknown; version?: unknown; provides?: unknown; authoring?: unknown };
  if (typeof row.moduleId !== "string" || !isModuleId(row.moduleId)) return undefined;
  if (typeof row.name !== "string" || row.name.length < 1 || row.name.length > 80) return undefined;
  if (typeof row.version !== "string" || row.version.length < 1 || row.version.length > 32) return undefined;
  if (!Array.isArray(row.provides)) return undefined;
  const provides = [];
  for (const item of row.provides) {
    if (!item || typeof item !== "object") return undefined;
    const provided = item as { capability?: unknown; version?: unknown };
    if (typeof provided.capability !== "string" || typeof provided.version !== "string") return undefined;
    if (provided.capability.length < 1 || provided.capability.length > 64 || provided.version.length < 1 || provided.version.length > 32) return undefined;
    provides.push({ capability: provided.capability, version: provided.version });
  }
  const surface = row.authoring === undefined ? undefined : readSurface(row.authoring);
  if (row.authoring !== undefined && !surface) return undefined;
  if (surface && !provides.some((item) => item.capability === surface.capability)) return undefined;
  return { manifest: { moduleId: row.moduleId, name: row.name, version: row.version, provides }, surface };
}

export function discoverInstalledProviders(
  manifests: readonly ManifestLike[],
  capability: string,
  range: string,
): ProviderChoice[] {
  const profiles = manifests.map((item) => ({
    id: item.moduleId + "@" + item.version,
    profile: { modules: [{ moduleId: item.moduleId, version: item.version }] },
  }));
  return providerChoices(profiles, manifests, capability, range);
}

export function readAuthoringDocument(value: unknown): ModuleSurface | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.format !== "cgp.authoring/1") return undefined;
  return readSurface(value);
}

/** Manifest-embedded surfaces may omit format. A present format must be cgp.authoring/1. */
function readSurface(value: unknown): ModuleSurface | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (!onlyKeys(row, ["format", "capability", "version", "components", "actions"])) return undefined;
  if (row.format !== undefined && row.format !== "cgp.authoring/1") return undefined;
  if (typeof row.capability !== "string" || !/^[a-z][a-z0-9.-]{0,63}$/.test(row.capability)) return undefined;
  if (typeof row.version !== "string" || row.version.length < 1 || row.version.length > 32 || /\s/.test(row.version)) return undefined;
  if (!Array.isArray(row.components) || row.components.length > 32) return undefined;
  const seenTypes = new Set<string>();
  const seenKeys = new Set<string>();
  const components: SurfaceComponent[] = [];
  for (const item of row.components) {
    const component = readComponent(item, seenTypes, seenKeys);
    if (!component) return undefined;
    components.push(component);
  }
  const actions = row.actions === undefined ? undefined : readActions(row.actions);
  if (row.actions !== undefined && !actions) return undefined;
  return { capability: row.capability, version: row.version, components, ...(actions ? { actions } : {}) };
}

function readComponent(value: unknown, seenTypes: Set<string>, seenKeys: Set<string>): SurfaceComponent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const component = value as Record<string, unknown>;
  if (!onlyKeys(component, ["type", "label", "fields"])) return undefined;
  if (typeof component.type !== "string" || !plainLabel(component.label) || !Array.isArray(component.fields)) return undefined;
  if (!/^[a-z][a-z0-9-]{0,24}$/.test(component.type) || seenTypes.has(component.type)) return undefined;
  if (component.fields.length > 24) return undefined;
  seenTypes.add(component.type);
  const fields: SurfaceField[] = [];
  for (const field of component.fields) {
    const read = readField(field, seenKeys);
    if (!read) return undefined;
    fields.push(read);
  }
  return { type: component.type, label: component.label, fields };
}

function readField(value: unknown, seenKeys: Set<string>): SurfaceField | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  if (!onlyKeys(entry, ["key", "label", "kind", "min", "max", "required", "default"])) return undefined;
  if (typeof entry.key !== "string" || !/^[a-z][a-z0-9-]{0,24}$/.test(entry.key) || seenKeys.has(entry.key)) return undefined;
  if (!plainLabel(entry.label)) return undefined;
  if (entry.kind !== "number" && entry.kind !== "text" && entry.kind !== "boolean") return undefined;
  seenKeys.add(entry.key);
  if (entry.required !== undefined && typeof entry.required !== "boolean") return undefined;
  const min = entry.min === undefined ? undefined : finite(entry.min) ? entry.min : undefined;
  const max = entry.max === undefined ? undefined : finite(entry.max) ? entry.max : undefined;
  if (entry.min !== undefined && min === undefined) return undefined;
  if (entry.max !== undefined && max === undefined) return undefined;
  if (min !== undefined && max !== undefined && min > max) return undefined;
  if (entry.kind !== "number" && (min !== undefined || max !== undefined)) return undefined;
  if (entry.default !== undefined && !validDefault(entry.kind, entry.default, min, max)) return undefined;
  return {
    key: entry.key,
    label: entry.label,
    kind: entry.kind,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(typeof entry.required === "boolean" ? { required: entry.required } : {}),
    ...(entry.default !== undefined ? { default: entry.default as string | number | boolean } : {}),
  };
}

function validDefault(kind: "number" | "text" | "boolean", value: unknown, min: number | undefined, max: number | undefined): boolean {
  if (kind === "number") {
    if (!finite(value)) return false;
    if (min !== undefined && value < min) return false;
    if (max !== undefined && value > max) return false;
    return true;
  }
  if (kind === "text") return typeof value === "string" && value.length <= 80;
  return typeof value === "boolean";
}

function readActions(value: unknown): SurfaceAction[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const seen = new Set<string>();
  const actions: SurfaceAction[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const action = item as Record<string, unknown>;
    if (!onlyKeys(action, ["id", "label"])) return undefined;
    if (typeof action.id !== "string" || !/^[a-z][a-z0-9-]{0,24}$/.test(action.id) || seen.has(action.id)) return undefined;
    if (!plainLabel(action.label)) return undefined;
    seen.add(action.id);
    actions.push({ id: action.id, label: action.label });
  }
  return actions;
}

function onlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function plainLabel(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 40 && !/[\u0000-\u001f<>]/.test(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
