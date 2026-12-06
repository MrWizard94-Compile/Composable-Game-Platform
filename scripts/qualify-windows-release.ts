/**
 * Checks a downloaded CGP-windows artifact before a development prerelease.
 * It recomputes SHA-256, reads provenance, and requires the smoke and install records.
 * It does not sign anything and it does not publish.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function qualifyWindowsRelease(directory: string, expectedSha: string): void {
  if (!/^[0-9a-f]{40}$/.test(expectedSha)) throw new Error("Expected source SHA is invalid.");
  const provenance = JSON.parse(readFileSync(join(directory, "build-provenance.json"), "utf8")) as {
    source?: unknown;
    signed?: unknown;
    unsigned?: unknown;
  };
  if (provenance.source !== expectedSha) {
    throw new Error("provenance source " + String(provenance.source) + " != " + expectedSha);
  }
  if (provenance.signed !== false || provenance.unsigned !== true) {
    throw new Error("qualified artifact is not labeled unsigned");
  }
  const sums = readFileSync(join(directory, "SHA256SUMS"), "utf8");
  const lines = sums.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.length > 0);
  if (lines.length < 2 || lines.length > 32) throw new Error("SHA256SUMS does not name the expected Windows files.");
  const names = new Set<string>();
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  (\S+)$/.exec(line);
    if (!match || !match[1] || !match[2]) throw new Error("SHA256SUMS line is invalid.");
    const name = match[2];
    if (name.includes("/") || name.includes("\\") || name.startsWith(".")) throw new Error("SHA256SUMS names a path.");
    if (names.has(name)) throw new Error("SHA256SUMS repeats " + name);
    names.add(name);
    const actual = createHash("sha256").update(readFileSync(join(directory, name))).digest("hex");
    if (actual !== match[1]) throw new Error("SHA-256 mismatch for " + name);
  }
  if (!names.has("CGP-portable.exe") || !names.has("CGP-setup.exe")) {
    throw new Error("SHA256SUMS is missing a Windows executable.");
  }
  const smoke = JSON.parse(readFileSync(join(directory, "diagnostics/portable/smoke.json"), "utf8")) as { ok?: unknown };
  if (smoke.ok !== true) throw new Error("portable smoke.json is not ok.");
  const install = JSON.parse(readFileSync(join(directory, "diagnostics/install/install-result.json"), "utf8")) as {
    ok?: unknown;
    signed?: unknown;
    physicalMachine?: unknown;
    sandboxDisabled?: unknown;
  };
  if (install.ok !== true) throw new Error("install-result.json is not ok.");
  if (install.signed !== false || install.physicalMachine !== false || install.sandboxDisabled !== false) {
    throw new Error("install-result.json is not an unsigned CI record.");
  }
}

const invoked = process.argv[1]?.endsWith("qualify-windows-release.ts");
if (invoked) {
  try {
    qualifyWindowsRelease(process.argv[2] ?? "", process.argv[3] ?? "");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
