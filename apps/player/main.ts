/**
 * Electron entry for the standalone player. It does not open the studio.
 */
import { app } from "electron";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openPlayerWindow } from "./host.ts";

const index = process.argv.indexOf("--export");
const exportDir = index >= 0 ? process.argv[index + 1] : "";

function assetDirectory(): string {
  if (typeof __dirname === "string" && __dirname.length > 0) return __dirname;
  return dirname(fileURLToPath(import.meta.url));
}

if (process.env.CGP_DESKTOP_NO_SANDBOX === "1") app.commandLine.appendSwitch("no-sandbox");

app.setName("CMSP Player");
const profile = process.env.CMSP_PLAYER_USER_DATA ?? process.env.CGP_PLAYER_USER_DATA;
if (profile) app.setPath("userData", profile);

void app.whenReady().then(async () => {
  if (!exportDir) throw new Error("CMSP Player needs --export <folder>.");
  await openPlayerWindow(exportDir, assetDirectory());
}).catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  app.exit(1);
});
