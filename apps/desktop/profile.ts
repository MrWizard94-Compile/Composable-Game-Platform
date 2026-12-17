import { existsSync } from "node:fs";
import { join } from "node:path";

// Select a profile in place. Never copy, merge, or delete a content store.
// Electron derives the development path from the private npm package name.
export function desktopProfile(appData: string, packaged: boolean, env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.CMSP_DESKTOP_USER_DATA || env.CGP_DESKTOP_USER_DATA;
  if (explicit) return explicit;
  const previous = join(appData, packaged ? "CGP" : "composable-game-platform");
  return existsSync(previous) ? previous : undefined;
}
