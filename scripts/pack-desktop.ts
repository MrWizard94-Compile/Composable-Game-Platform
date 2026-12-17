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
import { assertCgpWindowsExecutable, CGP_WINDOWS_COPYRIGHT } from "./pe-version.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stage = resolve(root, "dist/desktop-stage");
const output = resolve(root, "dist/desktop-pack");

await buildConsole();
const built = spawnSync(process.execPath, ["--experimental-strip-types", resolve(root, "scripts/build-desktop.ts")], {
  cwd: root,
  stdio: "inherit",
});
if (built.status !== 0) process.exit(built.status ?? 1);
const player = spawnSync(process.execPath, ["--experimental-strip-types", resolve(root, "scripts/build-player.ts")], {
  cwd: root,
  stdio: "inherit",
});
if (player.status !== 0) process.exit(player.status ?? 1);

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const relative of ["dist/desktop", "dist/console", "dist/player", "scripts", "src", "assets", "profiles"]) {
  cpSync(resolve(root, relative), resolve(stage, relative), { recursive: true });
}
mkdirSync(resolve(stage, "node_modules"), { recursive: true });
cpSync(resolve(root, "node_modules/esbuild"), resolve(stage, "node_modules/esbuild"), { recursive: true });
cpSync(resolve(root, "node_modules/@esbuild"), resolve(stage, "node_modules/@esbuild"), { recursive: true });
writeFileSync(resolve(stage, "package.json"), JSON.stringify({
  name: "cmsp",
  productName: "CMSP",
  private: true,
  version: "0.5.0",
  description: "Composable Modularized Software Platform desktop shell",
  author: { name: "Wizard Productions AI Studio" },
  main: "dist/desktop/main.cjs",
  type: "module",
  dependencies: { esbuild: "0.28.2" },
  devDependencies: { electron: "45.6.1" },
}, null, 2) + "\n");
writeFileSync(resolve(stage, "electron-builder.yml"), `
appId: net.wpaistudio.cgp
productName: CMSP
executableName: CMSP
copyright: ${JSON.stringify(CGP_WINDOWS_COPYRIGHT)}
asar: false
npmRebuild: false
directories:
  output: ${JSON.stringify(output)}
files:
  - package.json
  - dist/desktop/**
  - dist/console/**
  - dist/player/**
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
  artifactName: CMSP-portable.exe
nsis:
  artifactName: CMSP-setup.exe
  oneClick: false
  perMachine: false
  allowToChangeInstallationDirectory: true
  allowElevation: true
  createDesktopShortcut: true
  createStartMenuShortcut: true
  shortcutName: CMSP
  uninstallDisplayName: CMSP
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

const unpackedExe = resolve(output, "win-unpacked", "CMSP.exe");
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
  product: "CMSP",
  version: "0.5.0",
  electron: "45.6.1",
  signed: false,
  unsigned: true,
  resourceEditing: true,
  source: spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim(),
  fileDescription: "CMSP",
  legalCopyright: CGP_WINDOWS_COPYRIGHT,
  note: "No code-signing certificate was used. Icon and version metadata are resource edits, not a signature. An executable existing here is not evidence that it launched.",
}, null, 2) + "\n");
writeFileSync(resolve(output, "INSTALL.txt"), [
  "CMSP 0.5.0 unsigned Windows build",
  "",
  "These binaries are not code-signed. The icon and version resources are edits, not a signature.",
  "FileDescription and ProductName are both CMSP. The long description is LegalCopyright.",
  "A file in this folder is not evidence that the application launched, installed, or uninstalled.",
  "",
  "Portable",
  "  Run CMSP-portable.exe. It does not install.",
  "  Remove it by deleting that file. Settings and the content store stay in the Electron user-data folder until that folder is deleted.",
  "",
  "Installer",
  "  Run CMSP-setup.exe. The wizard asks for a directory. It is a per-user install unless you elevate.",
  "  The installer creates a Start Menu shortcut named CMSP when the machine allows shortcuts.",
  "  Remove CMSP from Windows Settings, Apps, or run Uninstall CMSP.exe in the install directory.",
  "  Uninstall does not delete the user-data folder.",
  "",
  "Windows CI uses a silent install into a path with no spaces. The /D switch is last and is not quoted:",
  "  CMSP-setup.exe /S /D=C:\\path-without-spaces",
  "  Uninstall CMSP.exe /S",
  "That sequence is not physical acceptance on a Human Director machine.",
  "",
  "Checksums are SHA256SUMS. The source commit is build-provenance.json.",
  "",
].join("\n"));
writeFileSync(resolve(output, "NOTICES.txt"), [
  "CMSP desktop build notices",
  "",
  "These binaries are unsigned. Resource editing (icon and version) is not code signing.",
  "An executable file is not evidence that the application launched, installed, or uninstalled.",
  "",
  "Electron 45.6.1 — MIT License — https://github.com/electron/electron",
  "electron-builder 26.18.0 — MIT License — https://github.com/electron-userland/electron-builder",
  "esbuild 0.28.2 — MIT License — https://github.com/evanw/esbuild",
  "",
  "CMSP application source is covered by the LICENSE file in the Composable Modularized Software Platform repository.",
  "No project license was changed to produce this build.",
  "",
].join("\n"));
console.log("Desktop pack files are in " + output);

function assertEditedExecutable(exePath: string): void {
  try {
    const identity = assertCgpWindowsExecutable(readFileSync(exePath), readFileSync(resolve(root, "assets/brand/icon.ico")));
    console.log("Unsigned " + identity.machine + " executable has CMSP VERSIONINFO and icon resources. It is not signed.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    mkdirSync(output, { recursive: true });
    writeFileSync(resolve(output, "metadata-check.txt"), exePath + "\n" + message + "\n");
    console.error(exePath);
    console.error(message);
    process.exit(1);
  }
}
