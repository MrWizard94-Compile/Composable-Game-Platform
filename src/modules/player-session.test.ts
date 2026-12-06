import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emptyScene } from "./scene.ts";
import { YARD_SOURCE, sealExport, writeYardExport } from "./player-fixture.ts";
import { createPlayerSession, publishPlayerSave } from "./player-session.ts";

test("the yard player does not import until authorize, then renders, saves, and restarts", async () => {
  assert.equal(YARD_SOURCE.includes("node:"), false);
  const root = mkdtempSync(join(tmpdir(), "cgp-player-"));
  try {
    writeYardExport(root);
    const session = createPlayerSession(root);
    assert.equal(session.summary().imported, false);
    assert.equal(session.summary().policy, "trusted-in-process");
    await assert.rejects(() => session.act("east"), /Authorize the export/);
    await assert.rejects(() => session.frame(), /Authorize the export/);
    assert.equal(session.summary().imported, false);
    const opened = await session.authorize();
    assert.equal(opened.imported, true);
    assert.match(opened.note, /not a sandbox/);
    const clock = await session.clock();
    assert.equal(clock.mode, "fixed");
    assert.equal(clock.hz, 4);
    const bindings = await session.bindings() as { keys?: Record<string, string> };
    assert.equal(bindings.keys?.d, "east");
    const before = await session.frame() as { ops?: { kind?: string }[] };
    assert.equal(before.ops?.some((item) => item.kind === "rect"), true);
    const moved = await session.act("east");
    assert.match(moved.detail, /x 16/);
    assert.equal(moved.outcome, "continue");
    assert.equal(moved.cue, "step");
    const tone = await session.tone("step") as { hz?: number };
    assert.equal(tone.hz, 180);
    const saved = await session.save();
    assert.equal(saved.ok, true);
    await session.act("east");
    assert.match((await session.status()).detail, /x 32/);
    assert.match((await session.status()).detail, /Win/);
    const restored = await session.restore(saved.document);
    assert.equal(restored.ok, true);
    assert.match((await session.status()).detail, /x 16/);
    await session.restart();
    assert.match((await session.status()).detail, /x 0/);
    await session.act("fail");
    assert.match((await session.status()).detail, /Fail/);
    await session.shutdown();
    await assert.rejects(() => session.act("step"), /Authorize the export/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("authorize is one composition, a changed export is not imported, and a failed seed is not authorized", async () => {
  const counter = globalThis as { __cgpYardRegisters?: number };
  const root = mkdtempSync(join(tmpdir(), "cgp-player-"));
  try {
    writeYardExport(root);
    counter.__cgpYardRegisters = 0;
    const session = createPlayerSession(root);
    const [first, second] = await Promise.all([session.authorize(), session.authorize()]);
    assert.equal(first.imported, true);
    assert.equal(second.imported, true);
    assert.equal(counter.__cgpYardRegisters, 1);
    const saved = await session.save();
    const foreign = { ...(saved.document as { fingerprint: string }), fingerprint: "not-this-export" };
    assert.equal((await session.restore(foreign)).ok, false);
    const pending = session.act("east");
    await assert.rejects(() => session.act("east"), /still stepping/);
    await pending;
    await session.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const tampered = mkdtempSync(join(tmpdir(), "cgp-player-"));
  try {
    writeYardExport(tampered);
    counter.__cgpYardRegisters = 0;
    const session = createPlayerSession(tampered);
    writeFileSync(join(tampered, "org.example.yard.mjs"), YARD_SOURCE + "\n");
    await assert.rejects(() => session.authorize(), /not imported/);
    assert.equal(session.summary().imported, false);
    assert.equal(counter.__cgpYardRegisters, 0);
  } finally {
    rmSync(tampered, { recursive: true, force: true });
  }

  const broken = mkdtempSync(join(tmpdir(), "cgp-player-"));
  try {
    const manifest = {
      moduleId: "org.example.badseed",
      name: "Bad Seed",
      version: "1.0.0",
      moduleApi: ">=1.0.0 <2.0.0",
      requires: [{ capability: "runtime.shell", version: "^1.0.0" }],
      provides: [{ capability: "cgp.scene", version: "1.0.0" }],
      connectsTo: [
        { slot: "runtime.seed", contract: "runtime.seed/1" },
        { slot: "runtime.status", contract: "runtime.status/1" },
      ],
      exposesSlots: [],
      permissions: [],
      author: "Example",
      license: "MIT",
    };
    writeFileSync(join(broken, "org.example.badseed.mjs"), `
export const implementation = {
  register(ctx) {
    ctx.contribute("runtime.seed", { id: "seed", payload() { throw new Error("seed refused"); } });
    ctx.contribute("runtime.status", { id: "status", payload() { return { phase: "Bad", detail: "no", outcome: "continue", terminal: false }; } });
  }
};
`);
    writeFileSync(join(broken, "org.example.badseed.manifest.json"), JSON.stringify(manifest) + "\n");
    writeFileSync(join(broken, "scene.json"), JSON.stringify(emptyScene("Bad")) + "\n");
    writeFileSync(join(broken, "cgp-export.json"), JSON.stringify({
      format: "cgp.export/1",
      name: "Bad",
      execution: "trusted-in-process",
      modules: [
        { moduleId: "org.cgp.runtime-shell", version: "1.0.0", role: "platform" },
        { moduleId: "org.example.badseed", version: "1.0.0", file: "org.example.badseed.mjs", manifest: "org.example.badseed.manifest.json" },
      ],
    }) + "\n");
    sealExport(broken);
    const session = createPlayerSession(broken);
    await assert.rejects(() => session.authorize(), /Export seed failed/);
    assert.equal(session.summary().imported, false);
  } finally {
    rmSync(broken, { recursive: true, force: true });
  }
});

test("a player save replaces the previous file only after the temporary write", () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-save-"));
  try {
    const path = join(root, "game.player-save.json");
    publishPlayerSave(path, "one\n");
    publishPlayerSave(path, "two\n");
    assert.equal(readFileSync(path, "utf8"), "two\n");
    assert.equal(readdirSync(root).some((name) => name.endsWith(".tmp")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
