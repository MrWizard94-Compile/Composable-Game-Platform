/**
 * Installs the NSIS setup, smoke-launches the installed CMSP.exe, then uninstalls it.
 * A non-zero exit is a failed sequence. This does not set CGP_DESKTOP_NO_SANDBOX.
 * It is Windows CI evidence, not physical acceptance on a Human Director machine.
 *
 * node --experimental-strip-types scripts/install-desktop.ts <CMSP-setup.exe> <install-dir> <diagnostics-dir>
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const setup = resolve(process.argv[2] ?? "");
const installDir = resolve(process.argv[3] ?? "");
const diagnostics = resolve(process.argv[4] ?? "");
const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

if (process.platform !== "win32") {
  console.error("NSIS install, launch, and uninstall run only on Windows. This machine is " + process.platform + ".");
  process.exit(2);
}
if (!process.argv[2] || !process.argv[3] || !process.argv[4]) {
  console.error("Usage: install-desktop.ts <setup.exe> <install-dir> <diagnostics-dir>");
  process.exit(2);
}
if (/\s/.test(installDir)) {
  console.error("NSIS /D cannot be quoted. The install directory must not contain spaces: " + installDir);
  process.exit(2);
}
if (!existsSync(setup)) {
  console.error("Installer was not found: " + setup);
  process.exit(1);
}

mkdirSync(diagnostics, { recursive: true });
mkdirSync(installDir, { recursive: true });

const installCode = run(setup, ["/S", "/D=" + installDir], "install.log");
const exe = join(installDir, "CMSP.exe");
if (installCode !== 0 || !existsSync(exe)) {
  finish(false, "The installer did not leave CMSP.exe in " + installDir + ".");
}

const shortcuts = shortcutReport();
const smoke = spawnSync(process.execPath, [
  "--experimental-strip-types",
  resolve(root, "scripts/smoke-desktop.ts"),
  exe,
  join(diagnostics, "smoke"),
], { stdio: "inherit" });
const smokeCode = smoke.status ?? 1;

const uninstaller = findUninstaller(installDir);
let uninstallCode = 1;
if (!uninstaller) {
  const listing = existsSync(installDir) ? readdirSync(installDir).join("\n") : "(missing)";
  writeFileSync(join(diagnostics, "uninstall.log"), "Uninstaller was not found under " + installDir + "\n" + listing + "\n");
} else {
  uninstallCode = run(uninstaller, ["/S"], "uninstall.log");
}
const gone = waitUntilGone(exe, 30000);
const shortcutOk = shortcuts.some((row) => row.found && row.path.includes("Start Menu"));
const ok = installCode === 0 && smokeCode === 0 && uninstallCode === 0 && gone && shortcutOk;
const reason = ok
  ? "Installed CMSP.exe, smoke launched it, and the uninstaller removed it."
  : "Install sequence failed. install=" + installCode + " smoke=" + smokeCode + " uninstall=" + uninstallCode + " exeGone=" + gone + " startMenu=" + shortcutOk;
finish(ok, reason);

function run(command: string, args: string[], logName: string, cwd?: string): number {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, cwd });
  const text = [result.stdout ?? "", result.stderr ?? "", result.error ? result.error.message : ""].join("");
  writeFileSync(join(diagnostics, logName), text);
  console.log("--- " + logName + " exit " + String(result.status) + " ---");
  if (text.trim()) console.log(text);
  return result.status ?? 1;
}

function findUninstaller(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  const name = readdirSync(dir).find((entry) => /^uninstall.*\.exe$/i.test(entry));
  return name ? join(dir, name) : undefined;
}

function shortcutReport(): { path: string; found: boolean }[] {
  const home = process.env.USERPROFILE ?? "";
  const appData = process.env.APPDATA ?? "";
  const programData = process.env.ProgramData ?? "";
  const rows = [
    join(home, "Desktop", "CMSP.lnk"),
    join(home, "OneDrive", "Desktop", "CMSP.lnk"),
    join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "CMSP.lnk"),
    join(programData, "Microsoft", "Windows", "Start Menu", "Programs", "CMSP.lnk"),
  ].map((path) => ({ path, found: path.length > 0 && existsSync(path) }));
  writeFileSync(join(diagnostics, "shortcuts.txt"), rows.map((row) => (row.found ? "found " : "missing ") + row.path).join("\n") + "\n");
  return rows;
}

function waitUntilGone(path: string, budgetMs: number): boolean {
  const started = Date.now();
  while (existsSync(path) && Date.now() - started < budgetMs) {
    spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 500)"]);
  }
  return !existsSync(path);
}

function finish(ok: boolean, reason: string): never {
  const record = {
    ok,
    reason,
    signed: false,
    sandboxDisabled: false,
    physicalMachine: false,
  };
  writeFileSync(join(diagnostics, "install-result.json"), JSON.stringify(record, null, 2) + "\n");
  console.log(reason);
  process.exit(ok ? 0 : 1);
}
