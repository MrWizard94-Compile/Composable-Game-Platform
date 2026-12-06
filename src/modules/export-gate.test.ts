import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emptyScene } from "./scene.ts";
import { inspectExport } from "./export-gate.ts";
import { sealExport } from "./player-fixture.ts";
import { createPlayerSession } from "./player-session.ts";

function yard(root: string, trace: string): void {
  mkdirSync(join(root, "modules"));
  const source = `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(trace)}, "imported\\n");
export const implementation = { register() {} };
`;
  writeFileSync(join(root, "modules/yard.mjs"), source);
  writeFileSync(join(root, "scene.json"), JSON.stringify(emptyScene("Yard")) + "\n");
  writeFileSync(join(root, "cgp-export.json"), JSON.stringify({
    format: "cgp.export/1",
    name: "Yard",
    execution: "trusted-in-process",
    modules: [
      { moduleId: "org.cgp.runtime-shell", version: "1.0.0", role: "platform" },
      { moduleId: "org.example.yard", version: "1.0.0", file: "modules/yard.mjs" },
    ],
  }) + "\n");
}

test("a missing integrity record is refused before the module file runs", () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-gate-"));
  const trace = join(root, "trace.txt");
  try {
    yard(root, trace);
    assert.throws(() => inspectExport(root), /integrity record is required/);
    assert.throws(() => createPlayerSession(root), /integrity record is required/);
    assert.equal(existsSync(trace), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bad hash and an unexpected executable are refused before the module file runs", () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-gate-"));
  const trace = join(root, "trace.txt");
  try {
    yard(root, trace);
    sealExport(root);
    const recordPath = join(root, "export-integrity.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as { files: Record<string, string> };
    record.files["cgp-export.json"] = "0".repeat(64);
    writeFileSync(recordPath, JSON.stringify(record) + "\n");
    assert.throws(() => inspectExport(root), /hash does not match/);
    assert.equal(existsSync(trace), false);
    sealExport(root);
    writeFileSync(join(root, "sneaky.mjs"), "export const implementation = { register() {} };\n");
    assert.throws(() => createPlayerSession(root), /unexpected executable/);
    assert.equal(existsSync(trace), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a symlink in the export is refused before the module file runs", () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-gate-"));
  const trace = join(root, "trace.txt");
  try {
    yard(root, trace);
    sealExport(root);
    symlinkSync(join(root, "modules/yard.mjs"), join(root, "modules/linked.mjs"));
    assert.throws(() => inspectExport(root), /symlink/);
    assert.equal(existsSync(trace), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
