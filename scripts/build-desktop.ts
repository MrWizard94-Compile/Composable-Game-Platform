import { mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = resolve(root, "dist/desktop/main.cjs");

rmSync(resolve(root, "dist/desktop"), { recursive: true, force: true });
mkdirSync(resolve(root, "dist/desktop"), { recursive: true });

await esbuild.build({
  absWorkingDir: root,
  entryPoints: ["apps/desktop/main.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node22",
  outfile,
  external: ["electron"],
  logLevel: "info",
});
console.log("CMSP desktop shell built at " + outfile);
