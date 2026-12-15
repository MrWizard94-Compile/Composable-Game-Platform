import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildReleasePackage } from "./release-pipeline.ts";

const repositoryRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function makeWritable(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) makeWritable(path);
    try { chmodSync(path, entry.isDirectory() ? 0o755 : 0o644); } catch {}
  }
  try { chmodSync(directory, 0o755); } catch {}
}

function fixture(t: { after(callback: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), "cgp-release-test-"));
  t.after(() => {
    makeWritable(root);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("JavaScript authoring project builds a clean release and immutable validated snapshot", async (t) => {
  const root = fixture(t);
  const source = join(repositoryRoot, "examples/starter-module");
  const release = join(root, "release");
  const staging = join(root, "staging");
  const result = await buildReleasePackage({
    sourceDirectory: source,
    releaseDirectory: release,
    stagingDirectory: staging,
  });

  assert.equal(result.summary.schema, "cgp.release-summary/1");
  assert.equal(result.summary.moduleId, "org.example.starter");
  assert.equal(result.summary.version, "1.0.0");
  assert.equal(result.summary.runtime, "javascript-esm");
  assert.equal(result.summary.resourceLimits.maxFiles, 4096);
  assert.equal(result.summary.resourceLimits.maxFileBytes, 64 * 1024 * 1024);
  assert.match(result.summary.packageTreeDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(result.summary.artifactDigest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(result.summary.files, ["cgp-package.json", "manifest.json", "module.mjs"]);
  assert.equal(JSON.parse(readFileSync(result.summaryPath, "utf8")).packageTreeDigest,
    result.summary.packageTreeDigest);
  assert.equal(lstatSync(join(staging, "module.mjs")).isFile(), true);
  assert.equal(lstatSync(join(staging, "module.mjs")).mode & 0o222, 0);
  assert.equal(lstatSync(staging).mode & 0o222, 0);
  assert.equal(readFileSync(join(release, "manifest.json"), "utf8"),
    readFileSync(join(source, "manifest.json"), "utf8"));
  assert.match(readFileSync(join(release, "module.mjs"), "utf8"), /implementation/);

  await assert.rejects(
    buildReleasePackage({ sourceDirectory: source, releaseDirectory: release, stagingDirectory: staging }),
    /already exists/,
  );
});

test("WebAssembly authoring project is staged without executing the guest", async (t) => {
  const root = fixture(t);
  const source = join(repositoryRoot, "examples/third-party-module");
  const result = await buildReleasePackage({
    sourceDirectory: source,
    releaseDirectory: join(root, "release"),
    stagingDirectory: join(root, "staging"),
  });

  assert.equal(result.summary.runtime, "wasm-core");
  assert.ok(result.summary.files.includes("module.wasm"));
  assert.ok(result.summary.files.includes("manifest.json"));
  assert.ok(result.summary.files.includes("cgp-package.json"));
  assert.equal(result.summary.files.includes("guest.json"), false);
  assert.match(result.summary.packageTreeDigest, /^sha256:[0-9a-f]{64}$/);
});

test("unsafe include paths and resource-limit violations are refused", async (t) => {
  const root = fixture(t);
  const source = join(repositoryRoot, "examples/starter-module");
  await assert.rejects(
    buildReleasePackage({
      sourceDirectory: source,
      releaseDirectory: join(root, "release"),
      stagingDirectory: join(root, "staging"),
      include: ["../outside"],
    }),
    /relative paths|parent component/,
  );

  const oversizedPathSource = join(root, "long-path-source");
  mkdirSync(oversizedPathSource);
  writeFileSync(join(oversizedPathSource, "manifest.json"),
    readFileSync(join(source, "manifest.json")));
  writeFileSync(join(oversizedPathSource, "module.ts"),
    "export const implementation = Object.freeze({});\n");
  const longName = "x".repeat(241);
  writeFileSync(join(oversizedPathSource, longName), "x");
  await assert.rejects(
    buildReleasePackage({
      sourceDirectory: oversizedPathSource,
      releaseDirectory: join(root, "long-release"),
      stagingDirectory: join(root, "long-staging"),
      include: [longName],
    }),
    /240-byte path limit/,
  );

  const sourceAlias = join(root, "source-alias");
  symlinkSync(source, sourceAlias, "dir");
  await assert.rejects(
    buildReleasePackage({
      sourceDirectory: source,
      releaseDirectory: join(sourceAlias, "release-inside-source"),
      stagingDirectory: join(root, "symlink-stage"),
    }),
    /overlap/,
  );
});

test("failed frozen staging publication preserves the original error and removes owned temporary trees", async (t) => {
  const root = fixture(t);
  const source = join(repositoryRoot, "examples/third-party-module");
  const release = join(root, "release");
  const staging = join(root, "staging");
  const original = fs.renameSync;
  const primary = Object.assign(new Error("injected staging publication failure"), { code: "EACCES" });
  let intercepted = false;
  const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === staging) {
      intercepted = true;
      assert.notEqual(lstatSync(from).mode & 0o200, 0);
      assert.equal(lstatSync(join(String(from), "cgp-package.json")).mode & 0o222, 0);
      throw primary;
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(buildReleasePackage({
      sourceDirectory: source, releaseDirectory: release, stagingDirectory: staging,
    }), error => error === primary);
    assert.equal(intercepted, true);
    assert.deepEqual(readdirSync(root), []);
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});

test("failed summary publication removes both outputs and the private summary temporary directory", async (t) => {
  const root = fixture(t);
  const source = join(repositoryRoot, "examples/third-party-module");
  const release = join(root, "release");
  const staging = join(root, "staging");
  const summaryFile = join(root, "summary.json");
  const primary = new Error("injected summary publication failure");
  const original = fs.renameSync;
  let intercepted = false;
  const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === summaryFile) {
      intercepted = true;
      assert.equal(lstatSync(staging).mode & 0o222, 0);
      assert.equal(lstatSync(release).isDirectory(), true);
      throw primary;
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(buildReleasePackage({
      sourceDirectory: source, releaseDirectory: release, stagingDirectory: staging, summaryFile,
    }), error => error === primary);
    assert.equal(intercepted, true);
    assert.deepEqual(readdirSync(root), []);
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});

test("staging publication moves only a writable root and seals it before the summary is published", async (t) => {
  const root = fixture(t);
  const source = join(root, "source");
  const release = join(root, "release");
  const staging = join(root, "staging");
  const summaryFile = join(root, "summary.json");
  const example = join(repositoryRoot, "examples/third-party-module");
  mkdirSync(join(source, "assets", "nested"), { recursive: true });
  writeFileSync(join(source, "manifest.json"), readFileSync(join(example, "manifest.json")));
  writeFileSync(join(source, "module.wasm"), readFileSync(join(example, "module.wasm")));
  writeFileSync(join(source, "assets", "nested", "value.txt"), "unchanged");
  const original = fs.renameSync;
  const seen: string[] = [];
  const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === staging) {
      seen.push("move");
      // Emulate the stricter root permission check on every test platform.
      if ((lstatSync(from).mode & 0o200) === 0) {
        throw Object.assign(new Error("staging root not writable for rename"), { code: "EACCES" });
      }
      for (const path of ["assets", "assets/nested", "assets/nested/value.txt", "module.wasm", "cgp-package.json"]) {
        assert.equal(lstatSync(join(String(from), path)).mode & 0o222, 0);
      }
    }
    if (to === summaryFile) {
      seen.push("summary");
      assert.equal(lstatSync(staging).mode & 0o222, 0);
      assert.equal(readFileSync(join(staging, "assets/nested/value.txt"), "utf8"), "unchanged");
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    const result = await buildReleasePackage({
      sourceDirectory: source, releaseDirectory: release, stagingDirectory: staging, summaryFile,
    });
    assert.deepEqual(seen, ["move", "summary"]);
    assert.equal(lstatSync(staging).mode & 0o222, 0);
    assert.equal(result.summary.packageTreeDigest, JSON.parse(readFileSync(summaryFile, "utf8")).packageTreeDigest);
    assert.deepEqual(readdirSync(root).sort(), ["release", "source", "staging", "summary.json"]);
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});

test("failure sealing the renamed staging root rolls back both outputs without publishing a summary", async (t) => {
  const root = fixture(t);
  const source = join(repositoryRoot, "examples/third-party-module");
  const release = join(root, "release");
  const staging = join(root, "staging");
  const primary = new Error("injected published root seal failure");
  const original = fs.chmodSync;
  let intercepted = false;
  const mocked = t.mock.method(fs, "chmodSync", (path: fs.PathLike, mode: Parameters<typeof fs.chmodSync>[1]) => {
    if (path === staging && mode === 0o555) {
      intercepted = true;
      assert.equal(lstatSync(release).isDirectory(), true);
      assert.equal(lstatSync(join(staging, "cgp-package.json")).mode & 0o222, 0);
      throw primary;
    }
    return original(path, mode);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(buildReleasePackage({
      sourceDirectory: source, releaseDirectory: release, stagingDirectory: staging,
    }), error => error === primary);
    assert.equal(intercepted, true);
    assert.deepEqual(readdirSync(root), []);
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});
