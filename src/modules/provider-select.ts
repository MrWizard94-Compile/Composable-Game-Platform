import { satisfies } from "../foundations/semver.ts";

/** A module manifest reduced to the fields discovery is allowed to read. */
export type ManifestLike = {
  moduleId: string;
  name: string;
  version: string;
  provides?: { capability: string; version: string }[];
};

export type ProfileLike = {
  id: string;
  profile: { modules: { moduleId: string; version: string }[] };
};

export type ProviderChoice = {
  profileId: string;
  moduleId: string;
  name: string;
  capability: string;
  version: string;
};

export type SurfaceField = {
  key: string;
  label: string;
  kind: "number" | "text" | "boolean";
  min?: number;
  max?: number;
};

export type SurfaceComponent = { type: string; label: string; fields: SurfaceField[] };

/** Declared by a module. The studio renders it and does not own the field list. */
export type ModuleSurface = { capability: string; version: string; components: SurfaceComponent[] };

/**
 * Profiles that pin exactly one module providing `capability` inside `range`.
 * The search key is the capability, never a module id. A profile that pins two
 * providers is omitted: Foundations would refuse that composition, and this
 * function does not choose a winner. When `locked` is set, the provider pin
 * must be one of those exact id and version pairs.
 */
export function providerChoices(
  profiles: readonly ProfileLike[],
  manifests: readonly ManifestLike[],
  capability: string,
  range: string,
  locked?: readonly { moduleId: string; version: string }[],
): ProviderChoice[] {
  const byId = new Map(manifests.map((item) => [item.moduleId, item]));
  const choices: ProviderChoice[] = [];
  for (const item of profiles) {
    const hits: ProviderChoice[] = [];
    for (const pin of item.profile.modules) {
      const manifest = byId.get(pin.moduleId);
      if (!manifest || manifest.version !== pin.version) continue;
      const provided = manifest.provides?.find((row) => row.capability === capability && satisfies(row.version, range));
      if (!provided) continue;
      if (locked && !locked.some((row) => row.moduleId === pin.moduleId && row.version === pin.version)) continue;
      hits.push({
        profileId: item.id,
        moduleId: pin.moduleId,
        name: manifest.name,
        capability,
        version: provided.version,
      });
    }
    if (hits.length === 1) choices.push(hits[0]);
  }
  return choices;
}
