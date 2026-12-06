/**
 * Discovers authoring providers from verified manifest records.
 * This module does not import package code and does not read the bundled catalog.
 */
import { isModuleId } from "../foundations/manifest.ts";
import { providerChoices, type ManifestLike, type ModuleSurface, type ProviderChoice, type SurfaceComponent, type SurfaceField } from "./provider-select.ts";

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
  const row = value as { format?: unknown };
  if (row.format !== "cgp.authoring/1") return undefined;
  return readSurface(value);
}

function readSurface(value: unknown): ModuleSurface | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as { capability?: unknown; version?: unknown; components?: unknown };
  if (typeof row.capability !== "string" || typeof row.version !== "string" || !Array.isArray(row.components)) return undefined;
  if (row.components.length > 32) return undefined;
  const components: SurfaceComponent[] = [];
  for (const item of row.components) {
    if (!item || typeof item !== "object") return undefined;
    const component = item as { type?: unknown; label?: unknown; fields?: unknown };
    if (typeof component.type !== "string" || typeof component.label !== "string" || !Array.isArray(component.fields)) return undefined;
    if (!/^[a-z][a-z0-9-]{0,24}$/.test(component.type) || component.label.length < 1 || component.label.length > 40) return undefined;
    const fields: SurfaceField[] = [];
    for (const field of component.fields) {
      if (!field || typeof field !== "object") return undefined;
      const entry = field as { key?: unknown; label?: unknown; kind?: unknown; min?: unknown; max?: unknown };
      if (typeof entry.key !== "string" || typeof entry.label !== "string") return undefined;
      const kind = entry.kind === "number" || entry.kind === "text" || entry.kind === "boolean" ? entry.kind : undefined;
      if (!kind) return undefined;
      if (entry.min !== undefined && typeof entry.min !== "number") return undefined;
      if (entry.max !== undefined && typeof entry.max !== "number") return undefined;
      fields.push({
        key: entry.key,
        label: entry.label,
        kind,
        min: typeof entry.min === "number" ? entry.min : undefined,
        max: typeof entry.max === "number" ? entry.max : undefined,
      });
    }
    components.push({ type: component.type, label: component.label, fields });
  }
  return { capability: row.capability, version: row.version, components };
}
