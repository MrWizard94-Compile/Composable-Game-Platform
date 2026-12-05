/**
 * Stages a clean app tree and runs electron-builder.
 * The staged tree is not a completed installation. Pass builder args after --.
 * Example: node --experimental-strip-types scripts/pack-desktop.ts -- --win portable
 */

import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
    - portable
    - nsis
  signAndEditExecutable: false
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
process.exit(builder.status ?? 1);
