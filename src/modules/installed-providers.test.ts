import assert from "node:assert/strict";
import test from "node:test";
import { discoverInstalledProviders, manifestDiscoveryRecord, readAuthoringDocument } from "./installed-providers.ts";

test("installed discovery reads a foreign manifest and does not execute it", () => {
  const discovered = manifestDiscoveryRecord({
    moduleId: "org.example.range",
    name: "Range",
    version: "1.0.0",
    provides: [{ capability: "cgp.scene", version: "1.0.0" }],
    authoring: {
      capability: "cgp.scene",
      version: "1.0.0",
      components: [{ type: "range", label: "Range", fields: [{ key: "speed", label: "Speed", kind: "number", min: 0, max: 32 }] }],
    },
  });
  assert.ok(discovered);
  assert.equal(discovered?.surface?.components[0]?.type, "range");
  assert.equal(manifestDiscoveryRecord({ moduleId: "not an id", name: "X", version: "1", provides: [] }), undefined);
  assert.equal(manifestDiscoveryRecord({
    moduleId: "org.example.range",
    name: "Range",
    version: "1.0.0",
    provides: [{ capability: "cgp.scene", version: "1.0.0" }],
    authoring: { capability: "cgp.scene", version: "1.0.0", components: [{ type: "range", label: "Range", fields: [{ key: "speed", label: "Speed", kind: "html" }] }] },
  }), undefined);
  const choices = discoverInstalledProviders([
    discovered!.manifest,
    { moduleId: "org.example.audio", name: "Audio", version: "1.0.0", provides: [{ capability: "cgp.audio", version: "1.0.0" }] },
  ], "cgp.scene", "^1.0.0");
  assert.equal(choices.length, 1);
  assert.equal(choices[0]?.moduleId, "org.example.range");
  assert.equal(choices[0]?.profileId, "org.example.range@1.0.0");
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    components: [{ type: "range", label: "Range", fields: [{ key: "speed", label: "Speed", kind: "number", min: 0, max: 32 }] }],
  })?.components[0]?.type, "range");
  assert.equal(readAuthoringDocument({ capability: "cgp.scene", version: "1.0.0", components: [] }), undefined);
});
