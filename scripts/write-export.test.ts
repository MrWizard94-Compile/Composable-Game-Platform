import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildReleasePackage } from "../src/packages/release-pipeline.ts";
import { registerStagedPackage } from "../src/packages/local-store.ts";
import { createProjectLock, snapshotProjectLock } from "../src/packages/project-lock.ts";
import { computeArtifactDigest } from "../src/packages/package-format.ts";
import { emptyScene } from "../src/modules/scene.ts";
import { modulesFromProjectSnapshot, writeGameExport } from "./write-export.ts";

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
    writeFileSync(join(dest, "notes.txt"), "user file\n");
    await writeGameExport(dest, { name: "Fifth", modules, scene: emptyScene("Fifth scene") }, { replaceOwned: true });
    const fifth = runPlayer(dest);
    assert.match(fifth, /"name":"Fifth"/);
    assert.match(fifth, /Tick 1/);
    assert.equal(readFileSync(join(dest, "notes.txt"), "utf8"), "user file\n");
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

test("export locks and unlisted files are not reclaimed", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cgp-export-"));
  const dest = join(parent, "game");
  try {
    const held = join(parent, ".game.cgp-staging-held1111");
    mkdirSync(held);
    writeFileSync(join(held, "busy.txt"), "busy");
    writeFileSync(join(parent, ".game.cgp-export.lock"), JSON.stringify({ pid: process.pid, token: "held", stage: held }));
    await assert.rejects(
      () => writeGameExport(dest, { name: "Held", modules, scene: emptyScene() }),
      /already owns/,
    );
    assert.equal(readFileSync(join(held, "busy.txt"), "utf8"), "busy");
    rmSync(join(parent, ".game.cgp-export.lock"));

    const dead = join(parent, ".game.cgp-staging-deadbeef");
    const other = join(parent, ".game.cgp-staging-other111");
    mkdirSync(dead);
    mkdirSync(other);
    writeFileSync(join(dead, "old.txt"), "old");
    writeFileSync(join(other, "keep.txt"), "keep");
    writeFileSync(join(parent, ".game.cgp-export.lock"), JSON.stringify({ pid: 2147483647, token: "dead", stage: dead }));
    await writeGameExport(dest, { name: "Recovered", modules, scene: emptyScene() });
    assert.equal(existsSync(dead), false);
    assert.equal(readFileSync(join(other, "keep.txt"), "utf8"), "keep");

    const marked = join(parent, "marked");
    mkdirSync(marked);
    writeFileSync(join(marked, "cgp-export.json"), JSON.stringify({ format: "cgp.export/1" }) + "\n");
    writeFileSync(join(marked, "notes.txt"), "mine\n");
    await assert.rejects(
      () => writeGameExport(marked, { name: "Marked", modules, scene: emptyScene() }, { replaceOwned: true }),
      /Refusing to delete/,
    );
    assert.equal(readFileSync(join(marked, "notes.txt"), "utf8"), "mine\n");

    const exportJson = readFileSync(join(dest, "cgp-export.json"));
    const sceneJson = readFileSync(join(dest, "scene.json"));
    writeFileSync(join(dest, "player.mjs"), "user player\n");
    writeFileSync(join(dest, "export-integrity.json"), JSON.stringify({
      format: "cgp.export-integrity/1",
      files: {
        "cgp-export.json": createHash("sha256").update(exportJson).digest("hex"),
        "scene.json": createHash("sha256").update(sceneJson).digest("hex"),
      },
    }) + "\n");
    await assert.rejects(
      () => writeGameExport(dest, { name: "Clash", modules, scene: emptyScene() }, { replaceOwned: true }),
      /user file occupies/,
    );
    assert.equal(readFileSync(join(dest, "player.mjs"), "utf8"), "user player\n");

    const backup = join(parent, ".game.cgp-backup");
    rmSync(dest, { recursive: true, force: true });
    await writeGameExport(dest, { name: "Kept", modules, scene: emptyScene("Kept scene") });
    const kept = readFileSync(join(dest, "player.mjs"));
    renameSync(dest, backup);
    await assert.rejects(
      () => writeGameExport(dest, { name: "Next", modules, scene: emptyScene() }),
      /Pass overwrite/,
    );
    assert.equal(existsSync(backup), false);
    assert.equal(readFileSync(join(dest, "player.mjs")).equals(kept), true);
    assert.match(readFileSync(join(dest, "cgp-export.json"), "utf8"), /Kept/);

    writeFileSync(join(dest, "notes.txt"), "stay\n");
    symlinkSync(join(dest, "notes.txt"), join(dest, "notes.link"));
    await assert.rejects(
      () => writeGameExport(dest, { name: "Linked", modules, scene: emptyScene() }, { replaceOwned: true }),
      /symlink/,
    );
    assert.equal(readFileSync(join(dest, "notes.txt"), "utf8"), "stay\n");
    assert.match(readFileSync(join(dest, "cgp-export.json"), "utf8"), /Kept/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("an unreadable export lock is not reclaimed", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cgp-export-"));
  const dest = join(parent, "game");
  const lock = join(parent, ".game.cgp-export.lock");
  writeFileSync(lock, "{");
  try {
    await assert.rejects(
      () => writeGameExport(dest, { name: "Locked", modules, scene: emptyScene() }),
      /unreadable/,
    );
    assert.equal(readFileSync(lock, "utf8"), "{");
    assert.equal(existsSync(dest), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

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

test("a built player runs package bytes through win, fail, and restart", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cgp-export-"));
  const dest = join(parent, "game");
  try {
    await writeGameExport(dest, {
      name: "Range",
      modules: [
        { moduleId: "org.cgp.runtime-shell", version: "1.0.0", role: "platform" },
        {
          moduleId: "org.example.range",
          version: "1.0.0",
          fileName: "org.example.range.mjs",
          source: new TextEncoder().encode(outside),
          manifestName: "org.example.range.manifest.json",
          manifest: new TextEncoder().encode(JSON.stringify({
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
          }) + "\n"),
        },
      ],
      scene: emptyScene("Range"),
      actions: ["step", "east", "fail", "restart", "step"],
      interactive: true,
    });
    const row = JSON.parse(runPlayer(dest)) as { modules: string[]; steps: string[]; detail: string };
    assert.equal(row.modules.includes("org.example.range"), true);
    assert.equal(row.modules.includes("org.cgp.runtime-shell"), true);
    assert.equal(row.modules.includes("org.cgp.scene-stage"), false);
    assert.equal(row.steps.some((item) => item.includes("Win")), true);
    assert.equal(row.steps.some((item) => item.includes("Fail")), true);
    assert.equal(row.steps.includes("restart"), true);
    assert.match(row.detail, /Tick 1/);
    const piped = spawnSync(process.execPath, [join(dest, "player.mjs")], { input: "step\neast\nquit\n", encoding: "utf8" });
    assert.equal(piped.status, 0, piped.stderr);
    const pipedRow = JSON.parse(piped.stdout) as { steps: string[] };
    assert.equal(pipedRow.steps.some((item) => item.includes("Win")), true);
    assert.equal(pipedRow.steps.at(-1), "quit");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a live lock does not restore a backup, and a crashed publish can be rolled back", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cgp-export-"));
  const dest = join(parent, "game");
  const backup = join(parent, ".game.cgp-backup");
  try {
    mkdirSync(backup);
    writeFileSync(join(backup, "cgp-export.json"), JSON.stringify({ format: "cgp.export/1" }) + "\n");
    writeFileSync(join(backup, "player.mjs"), "old player\n");
    const held = join(parent, ".game.cgp-staging-held1111");
    mkdirSync(held);
    writeFileSync(join(parent, ".game.cgp-export.lock"), JSON.stringify({ pid: process.pid, token: "held", stage: held }));
    await assert.rejects(
      () => writeGameExport(dest, { name: "Held", modules, scene: emptyScene() }),
      /already owns/,
    );
    assert.equal(existsSync(dest), false);
    assert.equal(readFileSync(join(backup, "player.mjs"), "utf8"), "old player\n");
    assert.equal(existsSync(held), true);
    rmSync(join(parent, ".game.cgp-export.lock"));
    rmSync(backup, { recursive: true, force: true });
    rmSync(held, { recursive: true, force: true });

    await writeGameExport(dest, { name: "Kept", modules, scene: emptyScene("Kept") });
    const before = readFileSync(join(dest, "player.mjs"));
    writeFileSync(join(parent, "secret.txt"), "secret\n");
    const integrity = JSON.parse(readFileSync(join(dest, "export-integrity.json"), "utf8")) as { files: Record<string, string> };
    integrity.files["../secret.txt"] = "abc";
    writeFileSync(join(dest, "export-integrity.json"), JSON.stringify(integrity) + "\n");
    await assert.rejects(
      () => writeGameExport(dest, { name: "Bad", modules, scene: emptyScene() }, { replaceOwned: true }),
      /Refusing to delete/,
    );
    assert.equal(readFileSync(join(parent, "secret.txt"), "utf8"), "secret\n");
    assert.equal(readFileSync(join(dest, "player.mjs")).equals(before), true);

    writeFileSync(join(dest, "export-integrity.json"), JSON.stringify({
      format: "cgp.export-integrity/1",
      files: {
        "cgp-export.json": createHash("sha256").update(readFileSync(join(dest, "cgp-export.json"))).digest("hex"),
        "scene.json": createHash("sha256").update(readFileSync(join(dest, "scene.json"))).digest("hex"),
        "player.mjs": createHash("sha256").update(before).digest("hex"),
      },
    }) + "\n");
    await assert.rejects(
      () => writeGameExport(dest, { name: "Next", modules, scene: emptyScene("Next") }, { overwrite: true, failpoint: "after-first-publish", crash: true }),
      /first replacement/,
    );
    assert.equal(existsSync(join(parent, ".game.cgp-journal")), true);
    await assert.rejects(
      () => writeGameExport(dest, { name: "Later", modules, scene: emptyScene("Later") }),
      /Pass overwrite/,
    );
    assert.equal(readFileSync(join(dest, "player.mjs")).equals(before), true);
    assert.equal(existsSync(join(parent, ".game.cgp-journal")), false);
    assert.match(runPlayer(dest), /"name":"Kept"/);

    await assert.rejects(
      () => writeGameExport(dest, { name: "Backup", modules, scene: emptyScene("Backup") }, { overwrite: true, failpoint: "after-first-backup" }),
      /first backup/,
    );
    assert.match(runPlayer(dest), /"name":"Kept"/);
    await assert.rejects(
      () => writeGameExport(dest, { name: "Clean", modules, scene: emptyScene("Clean") }, { overwrite: true, failpoint: "before-cleanup", crash: true }),
      /before cleanup/,
    );
    await assert.rejects(
      () => writeGameExport(dest, { name: "Later", modules, scene: emptyScene("Later") }),
      /Pass overwrite/,
    );
    assert.match(readFileSync(join(dest, "cgp-export.json"), "utf8"), /Clean/);
    assert.match(readFileSync(join(dest, "scene.json"), "utf8"), /Clean/);
    assert.equal(existsSync(join(parent, ".game.cgp-journal")), false);
    assert.equal(existsSync(join(parent, ".game.cgp-backup")), false);
    const committed = readFileSync(join(dest, "player.mjs"));

    writeFileSync(join(parent, ".game.cgp-journal"), JSON.stringify({
      dest,
      backup: join(parent, ".game.cgp-backup"),
      stage: join(parent, ".game.cgp-staging-onlycopy"),
      token: "0123456789abcdef",
      committed: false,
      ops: [{ op: "publish", name: "player.mjs", replaced: true }],
    }) + "\n");
    await assert.rejects(
      () => writeGameExport(dest, { name: "Only", modules, scene: emptyScene() }, { overwrite: true }),
      /only copy/,
    );
    assert.equal(readFileSync(join(dest, "player.mjs")).equals(committed), true);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a normal package export keeps the manifest beside the executable", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cgp-export-"));
  const source = join(parent, "source");
  const dest = join(parent, "game");
  mkdirSync(source);
  writeFileSync(join(source, "manifest.json"), JSON.stringify({
    moduleId: "org.example.range",
    name: "Range",
    version: "1.0.0",
    moduleApi: ">=1.0.0 <2.0.0",
    requires: [{ capability: "runtime.shell", version: "^1.0.0" }],
    provides: [{ capability: "cgp.scene", version: "1.0.0" }],
    connectsTo: [
      { slot: "runtime.seed", contract: "runtime.seed/1" },
      { slot: "runtime.act", contract: "runtime.act/1" },
      { slot: "runtime.status", contract: "runtime.status/1" },
    ],
    author: "Example",
    license: "MIT",
  }) + "\n");
  writeFileSync(join(source, "module.ts"), `
export const implementation = {
  register(ctx) {
    const stage = { tick: 0, x: 0, failed: false };
    ctx.keep(stage);
    ctx.contribute("runtime.seed", { id: "seed", payload() { stage.tick = 0; stage.x = 0; stage.failed = false; return {}; } });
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
      return { phase: "Range", detail: "Tick " + stage.tick + outcome + " pack", terminal: false };
    } });
  }
};
`);
  try {
    await buildReleasePackage({
      sourceDirectory: source,
      releaseDirectory: join(parent, "release"),
      stagingDirectory: join(parent, "stage"),
    });
    const store = join(parent, "store");
    const registered = await registerStagedPackage(join(parent, "stage"), store);
    const profile = {
      profileId: "org.example.range-project",
      name: "Range project",
      modules: [{ moduleId: "org.example.range", version: "1.0.0" }],
    };
    const lock = await createProjectLock(store, profile);
    const snap = await snapshotProjectLock(store, profile, lock, 8 * 1024 * 1024);
    const packed = snap.modules[0];
    assert.equal(snap.modules.length, 1);
    assert.equal(packed?.entry.packageTreeDigest, registered.entry.packageTreeDigest);
    const executable = packed?.files.find((item) => item.path === "module.mjs")?.bytes;
    const manifest = packed?.files.find((item) => item.path === "manifest.json")?.bytes;
    assert.ok(executable);
    assert.ok(manifest);
    assert.equal(Buffer.from(executable).includes(Buffer.from("export const manifest")), false);
    await writeGameExport(dest, {
      name: "Packed",
      modules: [
        { moduleId: "org.cgp.runtime-shell", version: "1.0.0", role: "platform" },
        {
          moduleId: "org.example.range",
          version: "1.0.0",
          fileName: "org.example.range.mjs",
          source: executable,
          manifestName: "org.example.range.manifest.json",
          manifest,
        },
      ],
      scene: emptyScene("Packed"),
      actions: ["step", "east", "fail", "restart", "step"],
    });
    const row = JSON.parse(runPlayer(dest)) as { modules: string[]; steps: string[]; detail: string };
    assert.equal(row.modules.includes("org.example.range"), true);
    assert.equal(row.modules.includes("org.cgp.runtime-shell"), true);
    assert.equal(row.modules.includes("org.cgp.scene-stage"), false);
    assert.equal(row.steps.some((item) => item.includes("Win")), true);
    assert.match(row.detail, /pack/);
    assert.equal(readFileSync(join(dest, "org.example.range.manifest.json")).equals(manifest), true);
  } finally {
    thaw(parent);
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a second process that dies after the commit boundary does not roll the export back", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cgp-export-"));
  const dest = join(parent, "game");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    await writeGameExport(dest, { name: "Old", modules, scene: emptyScene("Old") });
    const child = spawnSync(process.execPath, [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      [
        "import { writeGameExport } from " + JSON.stringify(pathToFileURL(join(root, "scripts/write-export.ts")).href) + ";",
        "import { emptyScene } from " + JSON.stringify(pathToFileURL(join(root, "src/modules/scene.ts")).href) + ";",
        "const modules = " + JSON.stringify(modules) + ";",
        "try {",
        "  await writeGameExport(" + JSON.stringify(dest) + ", { name: \"New\", modules, scene: emptyScene(\"New\") }, { overwrite: true, failpoint: \"before-cleanup\", crash: true });",
        "  process.exit(0);",
        "} catch (error) {",
        "  process.exit(2);",
        "}",
      ].join("\n"),
    ], { encoding: "utf8", cwd: root });
    assert.equal(child.status, 2, child.stderr);
    assert.equal(existsSync(join(parent, ".game.cgp-journal")), true);
    await assert.rejects(
      () => writeGameExport(dest, { name: "Again", modules, scene: emptyScene("Again") }),
      /Pass overwrite/,
    );
    assert.match(readFileSync(join(dest, "cgp-export.json"), "utf8"), /"name": "New"/);
    assert.equal(existsSync(join(parent, ".game.cgp-journal")), false);
    assert.equal(existsSync(join(parent, ".game.cgp-backup")), false);
    assert.match(runPlayer(dest), /"name":"New"/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

function thaw(directory: string): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) thaw(path);
    try { chmodSync(path, entry.isDirectory() ? 0o755 : 0o644); } catch { /* already writable */ }
  }
}

test("a locked export keeps a package resource tree and refuses a path that escapes it", () => {
  const artifact = new Uint8Array([1, 2, 3, 4]);
  const kept = modulesFromProjectSnapshot({
    modules: [{
      entry: {
        moduleId: "org.example.range",
        version: "1.0.0",
        artifactDigest: computeArtifactDigest(artifact),
        runtime: "javascript-esm",
      },
      manifest: { provides: [{ capability: "runtime.shell" }] },
      artifactBytes: artifact,
      files: [
        { path: "module.mjs", bytes: artifact },
        { path: "manifest.json", bytes: new TextEncoder().encode("{}\n") },
        { path: "authoring.json", bytes: new TextEncoder().encode("{\"format\":\"cgp.authoring/1\"}\n") },
      ],
    }],
  });
  assert.equal(kept[0]?.resources?.[0]?.fileName, "packages/org.example.range/authoring.json");
  assert.equal(kept[0]?.resources?.[0]?.packagePath, "authoring.json");
  const nested = modulesFromProjectSnapshot({
    modules: [{
      entry: {
        moduleId: "org.example.range",
        version: "1.0.0",
        artifactDigest: computeArtifactDigest(artifact),
        runtime: "javascript-esm",
      },
      manifest: { provides: [{ capability: "runtime.shell" }] },
      artifactBytes: artifact,
      files: [
        { path: "module.mjs", bytes: artifact },
        { path: "manifest.json", bytes: new TextEncoder().encode("{}\n") },
        { path: "art/sprite.png", bytes: new Uint8Array([9]) },
      ],
    }],
  });
  assert.equal(nested[0]?.resources?.[0]?.fileName, "packages/org.example.range/art/sprite.png");
  assert.equal(nested[0]?.resources?.[0]?.packagePath, "art/sprite.png");
  assert.throws(() => modulesFromProjectSnapshot({
    modules: [{
      entry: {
        moduleId: "org.example.range",
        version: "1.0.0",
        artifactDigest: computeArtifactDigest(artifact),
        runtime: "javascript-esm",
      },
      manifest: { provides: [{ capability: "runtime.shell" }] },
      artifactBytes: artifact,
      files: [
        { path: "module.mjs", bytes: artifact },
        { path: "manifest.json", bytes: new TextEncoder().encode("{}\n") },
        { path: "../sprite.png", bytes: new Uint8Array([9]) },
      ],
    }],
  }), /will not omit package resource/);
});


