import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { qualifyWindowsRelease, publishedReleaseMatches } from "./qualify-windows-release.ts";

const sha = "a".repeat(40);

function writeQualified(root: string, portable: string): void {
  mkdirSync(join(root, "diagnostics/portable"), { recursive: true });
  mkdirSync(join(root, "diagnostics/install"), { recursive: true });
  writeFileSync(join(root, "CMSP-portable.exe"), portable);
  writeFileSync(join(root, "CMSP-setup.exe"), "setup");
  const lines = ["CMSP-portable.exe", "CMSP-setup.exe"].map((name) => {
    const hex = createHash("sha256").update(read(root, name)).digest("hex");
    return hex + "  " + name;
  });
  writeFileSync(join(root, "SHA256SUMS"), lines.join("\n") + "\n");
  writeFileSync(join(root, "build-provenance.json"), JSON.stringify({ source: sha, signed: false, unsigned: true }) + "\n");
  writeFileSync(join(root, "diagnostics/portable/smoke.json"), JSON.stringify({ ok: true }) + "\n");
  writeFileSync(join(root, "diagnostics/install/install-result.json"), JSON.stringify({
    ok: true, signed: false, physicalMachine: false, sandboxDisabled: false,
  }) + "\n");
}

function read(root: string, name: string): Buffer {
  return Buffer.from(name === "CMSP-portable.exe" ? "portable-bytes" : "setup");
}

test("windows release qualification recomputes hashes and requires both smoke records", () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-qualify-"));
  try {
    writeQualified(root, "portable-bytes");
    assert.doesNotThrow(() => qualifyWindowsRelease(root, sha));
    writeFileSync(join(root, "CMSP-portable.exe"), "tampered");
    assert.throws(() => qualifyWindowsRelease(root, sha), /SHA-256 mismatch/);
    writeQualified(root, "portable-bytes");
    writeFileSync(join(root, "diagnostics/portable/smoke.json"), JSON.stringify({ ok: false }) + "\n");
    assert.throws(() => qualifyWindowsRelease(root, sha), /smoke.json/);
    writeQualified(root, "portable-bytes");
    writeFileSync(join(root, "build-provenance.json"), JSON.stringify({ source: "b".repeat(40), signed: false, unsigned: true }) + "\n");
    assert.throws(() => qualifyWindowsRelease(root, sha), /provenance source/);
    writeQualified(root, "portable-bytes");
    writeFileSync(join(root, "diagnostics/install/install-result.json"), JSON.stringify({
      ok: true, signed: false, physicalMachine: true, sandboxDisabled: false,
    }) + "\n");
    assert.throws(() => qualifyWindowsRelease(root, sha), /unsigned CI record/);
    const published = join(root, "published");
    mkdirSync(published);
    writeFileSync(join(published, "SHA256SUMS"), readFileSync(join(root, "SHA256SUMS")));
    writeFileSync(join(published, "CMSP-portable.exe"), "portable-bytes");
    writeFileSync(join(published, "CMSP-setup.exe"), "setup");
    assert.doesNotThrow(() => publishedReleaseMatches(root, published));
    writeFileSync(join(published, "CMSP-portable.exe"), "other-bytes");
    assert.throws(() => publishedReleaseMatches(root, published), /Published CMSP-portable.exe/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
