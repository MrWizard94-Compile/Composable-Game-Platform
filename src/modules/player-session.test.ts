import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { YARD_SOURCE, writeYardExport } from "./player-fixture.ts";
import { createPlayerSession } from "./player-session.ts";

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
