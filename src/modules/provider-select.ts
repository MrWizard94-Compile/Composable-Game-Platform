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
  /** Capability version that satisfied the requested range. Not the package version. */
  version: string;
  /** Exact package version from the profile pin. */
  moduleVersion: string;
};

export type SurfaceField = {
  key: string;
  label: string;
  kind: "number" | "text" | "boolean";
  min?: number;
  max?: number;
  default?: number | string | boolean;
  required?: boolean;
};

export type SurfaceComponent = { type: string; label: string; fields: SurfaceField[] };

export type SurfaceAction = { id: string; label: string };

/** Declared by a module. The studio renders it as text. It is not HTML, CSS, or script. */
export type ModuleSurface = {
  capability: string;
  version: string;
  components: SurfaceComponent[];
  actions?: SurfaceAction[];
};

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
  const byPin = new Map(manifests.map((item) => [item.moduleId + "\0" + item.version, item]));
  const choices: ProviderChoice[] = [];
  for (const item of profiles) {
    const hits: ProviderChoice[] = [];
    for (const pin of item.profile.modules) {
      const manifest = byPin.get(pin.moduleId + "\0" + pin.version);
      if (!manifest) continue;
      const provided = manifest.provides?.find((row) => row.capability === capability && satisfies(row.version, range));
      if (!provided) continue;
      if (locked && !locked.some((row) => row.moduleId === pin.moduleId && row.version === pin.version)) continue;
      hits.push({
        profileId: item.id,
        moduleId: pin.moduleId,
        name: manifest.name,
        capability,
        version: provided.version,
        moduleVersion: pin.version,
      });
    }
    if (hits.length === 1) choices.push(hits[0]);
  }
  return choices;
}
