import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emptyScene } from "../src/modules/scene.ts";
import { writeGameExport } from "./write-export.ts";

const modules = [
  { moduleId: "org.cgp.runtime-shell", version: "1.0.0" },
  { moduleId: "org.cgp.scene-stage", version: "1.0.0" },
];

function runPlayer(directory: string): string {
  const ran = spawnSync(process.execPath, [join(directory, "player.mjs")], { encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout;
}

test("a failed export leaves the previous player runnable", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cgp-export-"));
  const dest = join(parent, "game");
  const keep = join(parent, "keep.txt");
  writeFileSync(keep, "keep\n");
  try {
    await writeGameExport(dest, { name: "First", modules, scene: emptyScene("First scene") });
    const first = runPlayer(dest);
    assert.match(first, /"name":"First"/);
    assert.match(first, /Tick 1/);
    const before = readFileSync(join(dest, "player.mjs"));

    await assert.rejects(
      () => writeGameExport(dest, { name: "Second", modules, scene: emptyScene("Second scene") }, { overwrite: true, failpoint: "after-stage" }),
      /after staging/,
    );
    assert.equal(readFileSync(join(dest, "player.mjs")).equals(before), true);
    assert.match(runPlayer(dest), /"name":"First"/);
    assert.equal(readFileSync(keep, "utf8"), "keep\n");

    await assert.rejects(
      () => writeGameExport(dest, { name: "Third", modules, scene: emptyScene("Third scene") }, { overwrite: true, failpoint: "after-move-aside" }),
      /after moving/,
    );
    assert.equal(readFileSync(join(dest, "player.mjs")).equals(before), true);
    assert.match(runPlayer(dest), /"name":"First"/);
    assert.equal(readFileSync(keep, "utf8"), "keep\n");

    await writeGameExport(dest, { name: "Fourth", modules, scene: emptyScene("Fourth scene") }, { overwrite: true });
    const fourth = runPlayer(dest);
    assert.match(fourth, /"name":"Fourth"/);
    assert.match(fourth, /Tick 1/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("export publication refuses unrelated files, links, and a missing overwrite", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cgp-export-"));
  const dest = join(parent, "game");
  try {
    await assert.rejects(() => writeGameExport("/", { name: "Root", modules, scene: emptyScene() }), /filesystem root/);
    writeFileSync(dest, "not a directory\n");
    await assert.rejects(
      () => writeGameExport(dest, { name: "File", modules, scene: emptyScene() }, { overwrite: true }),
      /not a real directory/,
    );
    rmSync(dest);
    writeFileSync(join(parent, "notes.txt"), "mine\n");
    const foreign = join(parent, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "notes.txt"), "mine\n");
    await assert.rejects(
      () => writeGameExport(foreign, { name: "Nope", modules, scene: emptyScene() }, { overwrite: true }),
      /Refusing to delete/,
    );
    assert.equal(readFileSync(join(foreign, "notes.txt"), "utf8"), "mine\n");
    const link = join(parent, "linked");
    symlinkSync(foreign, link);
    await assert.rejects(
      () => writeGameExport(link, { name: "Link", modules, scene: emptyScene() }, { overwrite: true }),
      /not a real directory/,
    );
    assert.equal(readFileSync(join(foreign, "notes.txt"), "utf8"), "mine\n");
    await writeGameExport(dest, { name: "Once", modules, scene: emptyScene() });
    await assert.rejects(
      () => writeGameExport(dest, { name: "Twice", modules, scene: emptyScene() }),
      /Pass overwrite/,
    );
    assert.match(readFileSync(join(dest, "cgp-export.json"), "utf8"), /Once/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
