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
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    components: [
      { type: "range", label: "Range", fields: [{ key: "speed", label: "Speed", kind: "number", min: 4, max: 1 }] },
      { type: "range", label: "Again", fields: [] },
    ],
  }), undefined);
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    script: "alert(1)",
    components: [],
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
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    surprise: true,
    components: [],
  }), undefined);
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    components: [{ type: "range", label: "Range", fields: [{ key: "speed", label: "Speed", kind: "number", min: 8, max: 1 }] }],
  }), undefined);
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    components: [
      { type: "range", label: "A", fields: [{ key: "speed", label: "Speed", kind: "number" }] },
      { type: "range", label: "B", fields: [] },
    ],
  }), undefined);
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    components: [{ type: "range", label: "Range", fields: [{ key: "speed", label: "Speed", kind: "number" }, { key: "speed", label: "Again", kind: "number" }] }],
  }), undefined);
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "not a capability",
    version: "1.0.0",
    components: [],
  }), undefined);
  const declared = readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    actions: [{ id: "east", label: "East" }],
    components: [{ type: "range", label: "Range", fields: [{ key: "speed", label: "Speed", kind: "number", min: 0, max: 32, default: 4, required: true }] }],
  });
  assert.equal(declared?.actions?.[0]?.id, "east");
  assert.equal(declared?.components[0]?.fields[0]?.default, 4);
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    components: [{ type: "range", label: "Range", fields: [{ key: "speed", label: "Speed", kind: "number", min: 0, max: 1, default: 4 }] }],
  }), undefined);
  assert.equal(readAuthoringDocument({
    format: "cgp.authoring/1",
    capability: "cgp.scene",
    version: "1.0.0",
    components: [{ type: "range", label: "<b>Range</b>", fields: [] }],
  }), undefined);
});
