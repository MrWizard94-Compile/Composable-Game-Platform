import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emptyScene } from "./scene.ts";
import { runExportSession } from "./export-session.ts";
import { sealExport } from "./player-fixture.ts";

const manifest = {
  moduleId: "org.example.range",
  name: "Range",
  version: "1.0.0",
  moduleApi: ">=1.0.0 <2.0.0",
  requires: [{ capability: "runtime.shell", version: "^1.0.0", optional: false }],
  provides: [{ capability: "cgp.scene", version: "1.0.0" }],
  connectsTo: [
    { slot: "runtime.seed", contract: "runtime.seed/1" },
    { slot: "runtime.act", contract: "runtime.act/1" },
    { slot: "runtime.status", contract: "runtime.status/1" },
  ],
  exposesSlots: [],
  permissions: [],
  author: "Example",
  license: "MIT",
};

const implementation = `
const stage = { tick: 0, failed: false, x: 0 };
export const implementation = {
  register(ctx) {
    ctx.contribute("runtime.seed", { id: "seed", payload() { stage.tick = 0; stage.failed = false; stage.x = 0; return {}; } });
    ctx.contribute("runtime.act", { id: "act", payload(input) {
      const action = input && typeof input === "object" && "action" in input ? input.action : "";
      if (action === "step") stage.tick += 1;
      else if (action === "east") { stage.x += 8; stage.tick += 1; }
      else if (action === "fail") { stage.failed = true; stage.tick += 1; }
      else throw new Error("unknown");
      return {};
    } });
    ctx.contribute("runtime.status", { id: "status", payload() {
      const outcome = stage.failed ? " Fail" : stage.x >= 8 ? " Win" : "";
      return { phase: "Range", detail: "Tick " + stage.tick + outcome, terminal: false };
    } });
  }
};
`;

const embedded = "export const manifest = " + JSON.stringify(manifest) + ";\n" + implementation;

test("a file-backed export plays an outside module through win, fail, and restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-play-"));
  try {
    mkdirSync(join(root, "modules"));
    writeFileSync(join(root, "modules/range.mjs"), embedded);
    writeFileSync(join(root, "modules/range.manifest.json"), JSON.stringify(manifest) + "\n");
    writeFileSync(join(root, "scene.json"), JSON.stringify(emptyScene("Range")) + "\n");
    writeFileSync(join(root, "cgp-export.json"), JSON.stringify({
      format: "cgp.export/1",
      name: "Range",
      modules: [
        { moduleId: "org.cgp.runtime-shell", version: "1.0.0", role: "platform" },
        { moduleId: "org.example.range", version: "1.0.0", file: "modules/range.mjs", manifest: "modules/range.manifest.json" },
      ],
      actions: ["step", "east", "fail", "restart", "step"],
    }) + "\n");
    sealExport(root);
    const row = JSON.parse(await runExportSession(root)) as { name: string; detail: string; modules: string[]; steps: string[] };
    assert.equal(row.name, "Range");
    assert.deepEqual(row.modules, ["org.cgp.runtime-shell", "org.example.range"]);
    assert.equal(row.steps.some((item) => item.includes("Win")), true);
    assert.equal(row.steps.some((item) => item.includes("Fail")), true);
    assert.equal(row.steps.includes("restart"), true);
    assert.match(row.detail, /Tick 1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an export without module files still steps the recorded scene modules once", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-play-"));
  try {
    writeFileSync(join(root, "scene.json"), JSON.stringify(emptyScene("Bundled")) + "\n");
    writeFileSync(join(root, "cgp-export.json"), JSON.stringify({
      format: "cgp.export/1",
      name: "Bundled",
      modules: [
        { moduleId: "org.cgp.runtime-shell", version: "1.0.0" },
        { moduleId: "org.cgp.scene-stage", version: "1.0.0" },
      ],
    }) + "\n");
    sealExport(root);
    const row = JSON.parse(await runExportSession(root)) as { detail: string; modules: string[] };
    assert.match(row.detail, /Tick 1/);
    assert.equal(row.modules.includes("org.cgp.scene-stage"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a package executable keeps its manifest in a separate file", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-play-"));
  try {
    mkdirSync(join(root, "modules"));
    writeFileSync(join(root, "modules/range.mjs"), implementation);
    assert.equal(implementation.includes("export const manifest"), false);
    writeFileSync(join(root, "modules/range.manifest.json"), JSON.stringify(manifest) + "\n");
    writeFileSync(join(root, "scene.json"), JSON.stringify(emptyScene("Range")) + "\n");
    writeFileSync(join(root, "cgp-export.json"), JSON.stringify({
      format: "cgp.export/1",
      name: "Range",
      modules: [
        { moduleId: "org.cgp.runtime-shell", version: "1.0.0", role: "platform" },
        { moduleId: "org.example.range", version: "1.0.0", file: "modules/range.mjs", manifest: "modules/range.manifest.json" },
      ],
      actions: ["step", "east"],
    }) + "\n");
    sealExport(root);
    const row = JSON.parse(await runExportSession(root)) as { modules: string[]; detail: string };
    assert.deepEqual(row.modules, ["org.cgp.runtime-shell", "org.example.range"]);
    assert.match(row.detail, /Win/);
    writeFileSync(join(root, "cgp-export.json"), JSON.stringify({
      format: "cgp.export/1",
      name: "Range",
      modules: [
        { moduleId: "org.cgp.runtime-shell", version: "1.0.0", role: "platform" },
        { moduleId: "org.example.range", version: "1.0.0", file: "modules/range.mjs" },
      ],
      actions: ["step"],
    }) + "\n");
    await assert.rejects(() => runExportSession(root), /hash does not match/);
    sealExport(root);
    await assert.rejects(() => runExportSession(root), /Package executables do not embed one/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a changed export is refused before import, and a nested resource is the verified bytes", async () => {
  const side = globalThis as { __cgpImportSideEffect?: number; __cgpSprite?: number };
  const root = mkdtempSync(join(tmpdir(), "cgp-play-"));
  try {
    mkdirSync(join(root, "modules"));
    mkdirSync(join(root, "packages/org.example.range/art"), { recursive: true });
    const source = `
globalThis.__cgpImportSideEffect = (globalThis.__cgpImportSideEffect ?? 0) + 1;
let sprite = 0;
export const implementation = {
  openResources(resources) {
    sprite = resources.read("art/sprite.png")[0];
    globalThis.__cgpSprite = sprite;
  },
  register(ctx) {
    ctx.contribute("runtime.seed", { id: "seed", payload() { return {}; } });
    ctx.contribute("runtime.act", { id: "act", payload() { return {}; } });
    ctx.contribute("runtime.status", { id: "status", payload() { return { phase: "Range", detail: "sprite " + sprite, terminal: false }; } });
  }
};
`;
    writeFileSync(join(root, "modules/range.mjs"), source);
    writeFileSync(join(root, "modules/range.manifest.json"), JSON.stringify(manifest) + "\n");
    writeFileSync(join(root, "packages/org.example.range/art/sprite.png"), new Uint8Array([9]));
    writeFileSync(join(root, "scene.json"), JSON.stringify(emptyScene("Range")) + "\n");
    writeFileSync(join(root, "cgp-export.json"), JSON.stringify({
      format: "cgp.export/1",
      name: "Range",
      modules: [
        { moduleId: "org.cgp.runtime-shell", version: "1.0.0", role: "platform" },
        { moduleId: "org.example.range", version: "1.0.0", file: "modules/range.mjs", manifest: "modules/range.manifest.json" },
      ],
      resources: [{ moduleId: "org.example.range", path: "art/sprite.png", file: "packages/org.example.range/art/sprite.png" }],
      actions: ["step"],
    }) + "\n");
    sealExport(root);
    side.__cgpImportSideEffect = 0;
    const { inspectExport } = await import("./export-gate.ts");
    const { loadExportPackages } = await import("./export-session.ts");
    const inspected = inspectExport(root);
    writeFileSync(join(root, "modules/range.mjs"), source + "\n");
    await assert.rejects(() => loadExportPackages(inspected), /not imported/);
    assert.equal(side.__cgpImportSideEffect, 0);
    writeFileSync(join(root, "modules/range.mjs"), source);
    sealExport(root);
    const row = JSON.parse(await runExportSession(root)) as { detail: string };
    assert.match(row.detail, /sprite 9/);
    assert.equal(side.__cgpSprite, 9);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
