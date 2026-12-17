import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(root, "dist/player");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await esbuild.build({
  absWorkingDir: root,
  entryPoints: ["apps/player/main.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node22",
  outfile: resolve(out, "main.cjs"),
  external: ["electron"],
  logLevel: "silent",
});
await esbuild.build({
  absWorkingDir: root,
  entryPoints: ["apps/player/preload.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node22",
  outfile: resolve(out, "preload.cjs"),
  external: ["electron"],
  logLevel: "silent",
});
await esbuild.build({
  absWorkingDir: root,
  entryPoints: ["apps/player/page.ts"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  outfile: resolve(out, "page.js"),
  logLevel: "silent",
});
cpSync(resolve(root, "apps/player/index.html"), resolve(out, "index.html"));
console.log("CMSP player built at " + out);
