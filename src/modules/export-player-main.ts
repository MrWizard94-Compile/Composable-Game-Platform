/**
 * Standalone scene player. esbuild bundles this file into an export folder.
 * It reads the sibling export documents and does not open the authoring workspace.
 * Each action is one caller-driven step. This is not a Windows game and it does not include Node.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runExportSession } from "./export-session.ts";

const root = dirname(fileURLToPath(import.meta.url));
const identity = JSON.parse(readFileSync(resolve(root, "cgp-export.json"), "utf8")) as { interactive?: boolean };
const lines = identity.interactive === true
  ? readFileSync(0, "utf8").split(/\r?\n/).map((item) => item.trim()).filter((item) => item.length > 0)
  : [];
console.log(await runExportSession(root, lines.length > 0 ? lines : undefined));
