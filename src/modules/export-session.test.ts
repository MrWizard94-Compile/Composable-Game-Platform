import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emptyScene } from "./scene.ts";
import { runExportSession } from "./export-session.ts";

const outside = `
const stage = { tick: 0, failed: false, x: 0 };
export const manifest = {
  moduleId: "org.example.range",
  name: "Range",
  version: "1.0.0",
  moduleApi: ">=1.0.0 <2.0.0",
  requires: [{ capability: "runtime.shell", version: "^1.0.0", optional: false }],
  provides: [{ capability: "cgp.scene", version: "1.0.0" }],
  connectsTo: [
    { slot: "runtime.seed", contract: "runtime.seed/1" },
    { slot: "runtime.act", contract: "runtime.act/1" },
    { slot: "runtime.status", contract: "runtime.status/1" }
  ],
  exposesSlots: [],
  permissions: [],
  author: "Example",
  license: "MIT"
};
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

test("a file-backed export plays an outside module through win, fail, and restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-play-"));
  try {
    mkdirSync(join(root, "modules"));
    writeFileSync(join(root, "modules/range.mjs"), outside);
    writeFileSync(join(root, "scene.json"), JSON.stringify(emptyScene("Range")) + "\n");
    writeFileSync(join(root, "cgp-export.json"), JSON.stringify({
      format: "cgp.export/1",
      name: "Range",
      modules: [{ moduleId: "org.example.range", version: "1.0.0", file: "modules/range.mjs" }],
      actions: ["step", "east", "fail", "restart", "step"],
    }) + "\n");
    const row = JSON.parse(await runExportSession(root)) as { name: string; detail: string; modules: string[]; steps: string[] };
    assert.equal(row.name, "Range");
    assert.equal(row.modules.includes("org.example.range"), true);
    assert.equal(row.modules.includes("org.cgp.runtime-shell"), true);
    assert.equal(row.modules.includes("org.cgp.scene-stage"), false);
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
    const row = JSON.parse(await runExportSession(root)) as { detail: string; modules: string[] };
    assert.match(row.detail, /Tick 1/);
    assert.equal(row.modules.includes("org.cgp.scene-stage"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
