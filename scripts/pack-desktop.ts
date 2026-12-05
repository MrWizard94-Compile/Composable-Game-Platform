/**
 * Stages a clean app tree and runs electron-builder.
 * The staged tree is not a completed installation. Pass builder args after --.
 * Example: node --experimental-strip-types scripts/pack-desktop.ts -- --win portable
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildConsole } from "./build-console.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stage = resolve(root, "dist/desktop-stage");
const output = resolve(root, "dist/desktop-pack");

await buildConsole();
const built = spawnSync(process.execPath, ["--experimental-strip-types", resolve(root, "scripts/build-desktop.ts")], {
  cwd: root,
  stdio: "inherit",
});
if (built.status !== 0) process.exit(built.status ?? 1);

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const relative of ["dist/desktop", "dist/console", "scripts", "src", "assets", "profiles"]) {
  cpSync(resolve(root, relative), resolve(stage, relative), { recursive: true });
}
mkdirSync(resolve(stage, "node_modules"), { recursive: true });
cpSync(resolve(root, "node_modules/esbuild"), resolve(stage, "node_modules/esbuild"), { recursive: true });
cpSync(resolve(root, "node_modules/@esbuild"), resolve(stage, "node_modules/@esbuild"), { recursive: true });
writeFileSync(resolve(stage, "package.json"), JSON.stringify({
  name: "cgp",
  productName: "CGP",
  private: true,
  version: "0.5.0",
  description: "Composable Game Platform desktop shell",
  author: "Wizard Productions AI Studio",
  main: "dist/desktop/main.cjs",
  type: "module",
  dependencies: { esbuild: "0.28.2" },
  devDependencies: { electron: "45.6.1" },
}, null, 2) + "\n");
writeFileSync(resolve(stage, "electron-builder.yml"), `
appId: net.wpaistudio.cgp
productName: CGP
executableName: CGP
asar: false
npmRebuild: false
directories:
  output: ${JSON.stringify(output)}
files:
  - package.json
  - dist/desktop/**
  - dist/console/**
  - assets/**
  - scripts/**
  - src/**
  - profiles/**
  - node_modules/esbuild/**
  - node_modules/@esbuild/**
win:
  icon: assets/brand/icon.ico
  target:
    - dir
    - portable
    - nsis
  # Resource editing writes the icon and version. It is not code signing.
  # No certificate is configured, so the binaries stay unsigned.
portable:
  artifactName: CGP-portable.exe
nsis:
  artifactName: CGP-setup.exe
  oneClick: false
  perMachine: false
  allowToChangeInstallationDirectory: true
  allowElevation: true
  uninstallDisplayName: CGP
  deleteAppDataOnUninstall: false
linux:
  icon: assets/brand/icon.png
  target:
    - dir
  category: Development
mac:
  icon: assets/brand/icon.png
  target:
    - dir
  identity: null
`.trim() + "\n");

const extra = process.argv.slice(2).filter((arg) => arg !== "--");
const builder = spawnSync(process.execPath, [
  resolve(root, "node_modules/electron-builder/cli.js"),
  "--projectDir", stage,
  "--config", resolve(stage, "electron-builder.yml"),
  "--publish", "never",
  ...extra,
], { cwd: stage, stdio: "inherit" });
if ((builder.status ?? 1) !== 0) process.exit(builder.status ?? 1);

const unpacked = resolve(output, "win-unpacked", "resources", "app");
if (existsSync(unpacked)) {
  const esbuildBinary = process.platform === "win32" ? "esbuild.exe" : "esbuild";
  const esbuildPackage = "node_modules/@esbuild/" + process.platform + "-" + process.arch;
  const esbuildCandidates = [
    esbuildPackage + "/bin/" + esbuildBinary,
    esbuildPackage + "/" + esbuildBinary,
  ];
  const esbuildFound = esbuildCandidates.find((relative) => existsSync(resolve(unpacked, relative)));
  const required = [
    "dist/desktop/main.cjs",
    "dist/console/index.html",
    "scripts/serve-console.ts",
    "assets/brand/icon.ico",
    "node_modules/esbuild/package.json",
    esbuildFound ?? esbuildCandidates.join(" or "),
  ];
  const missing = required.filter((relative) => !existsSync(resolve(unpacked, relative)));
  if (missing.length > 0) {
    console.error("The Windows package is missing files the studio needs to start:");
    for (const relative of missing) console.error("  " + relative);
    process.exit(1);
  }
  console.log("Windows package contains the shell, studio server, icon, and esbuild.");
}

const unpackedExe = resolve(output, "win-unpacked", "CGP.exe");
if (existsSync(unpackedExe)) assertEditedExecutable(unpackedExe);

const sums: string[] = [];
if (existsSync(output)) {
  for (const name of readdirSync(output)) {
    if (!name.endsWith(".exe")) continue;
    const bytes = readFileSync(resolve(output, name));
    sums.push(createHash("sha256").update(bytes).digest("hex") + "  " + name);
  }
}
if (sums.length > 0) writeFileSync(resolve(output, "SHA256SUMS"), sums.sort().join("\n") + "\n");
writeFileSync(resolve(output, "build-provenance.json"), JSON.stringify({
  product: "CGP",
  version: "0.5.0",
  electron: "45.6.1",
  signed: false,
  unsigned: true,
  resourceEditing: true,
  note: "No code-signing certificate was used. Icon and version metadata are resource edits, not a signature. An executable existing here is not evidence that it launched.",
}, null, 2) + "\n");
writeFileSync(resolve(output, "NOTICES.txt"), [
  "CGP desktop build notices",
  "",
  "These binaries are unsigned. Resource editing (icon and version) is not code signing.",
  "An executable file is not evidence that the application launched, installed, or uninstalled.",
  "",
  "Electron 45.6.1 — MIT License — https://github.com/electron/electron",
  "electron-builder 26.18.0 — MIT License — https://github.com/electron-userland/electron-builder",
  "esbuild 0.28.2 — MIT License — https://github.com/evanw/esbuild",
  "",
  "CGP application source is covered by the LICENSE file in the Composable Game Platform repository.",
  "No project license was changed to produce this build.",
  "",
].join("\n"));
console.log("Desktop pack files are in " + output);

function assertEditedExecutable(exePath: string): void {
  const exe = readFileSync(exePath);
  const asUtf16 = (text: string) => Buffer.from(text, "utf16le");
  const identity = [
    "CGP",
    "0.5.0",
    "Wizard Productions AI Studio",
    "Composable Game Platform desktop shell",
  ];
  const missing = identity.filter((text) => !exe.includes(asUtf16(text)));
  if (missing.length > 0) {
    console.error(exePath + " is missing Windows version metadata: " + missing.join(", "));
    console.error("Resource editing did not embed the application identity. This is not a signature check.");
    process.exit(1);
  }
  const icon = readFileSync(resolve(root, "assets/brand/icon.ico"));
  const imageCount = icon.readUInt16LE(4);
  const imageOffset = icon.readUInt32LE(18);
  const imageBytes = icon.readUInt32LE(14);
  if (imageCount < 1 || imageOffset <= 0 || imageBytes < 16 || imageOffset + 16 > icon.length) {
    console.error("assets/brand/icon.ico is not a usable icon file.");
    process.exit(1);
  }
  const sample = icon.subarray(imageOffset, imageOffset + Math.min(64, imageBytes, icon.length - imageOffset));
  if (!exe.includes(sample)) {
    console.error(exePath + " does not contain the CGP icon image bytes.");
    console.error("Resource editing did not embed the icon. This is not a signature check.");
    process.exit(1);
  }
  console.log("Unsigned Windows executable contains the CGP version metadata and icon bytes.");
}
