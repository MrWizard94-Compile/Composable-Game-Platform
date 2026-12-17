/**
 * Launches a packaged CMSP executable and prints its smoke record.
 * A missing record or ok:false is a failure. This does not disable the Electron sandbox.
 */

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const executable = resolve(process.argv[2] ?? "");
if (!existsSync(executable)) {
  console.error("Packaged executable was not found: " + executable);
  process.exit(1);
}

const data = join(tmpdir(), "cgp-smoke-" + Date.now().toString(36));
mkdirSync(data, { recursive: true });
const child = spawn(executable, [], {
  env: { ...process.env, CGP_DESKTOP_SMOKE: "1", CGP_DESKTOP_USER_DATA: data },
  stdio: "inherit",
});
const timer = setTimeout(() => {
  console.error("Packaged executable did not exit within 120s.");
  child.kill();
}, 120000);
const code = await new Promise<number>((resolveExit) => {
  child.once("exit", (status) => {
    clearTimeout(timer);
    resolveExit(status ?? 1);
  });
  child.once("error", (error) => {
    clearTimeout(timer);
    console.error(error.message);
    resolveExit(1);
  });
});

function dump(name: string): string | undefined {
  const path = join(data, name);
  if (!existsSync(path)) {
    console.error(name + " was not written.");
    return undefined;
  }
  const text = readFileSync(path, "utf8");
  console.log("--- " + name + " ---");
  console.log(text);
  return text;
}

dump("startup.log");
const smokeText = dump("smoke.json");
const diagnostics = process.argv[3];
if (diagnostics) {
  mkdirSync(diagnostics, { recursive: true });
  for (const name of ["startup.log", "smoke.json"]) {
    const source = join(data, name);
    if (existsSync(source)) copyFileSync(source, join(diagnostics, name));
  }
}
let smokeOk = false;
if (smokeText) {
  try {
    const row = JSON.parse(smokeText) as { ok?: boolean };
    smokeOk = row.ok === true;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
}
if (code !== 0 || !smokeOk) process.exit(code === 0 ? 1 : code);
console.log("Packaged executable smoke passed.");
