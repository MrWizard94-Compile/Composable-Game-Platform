/**
 * Desktop process order. The window toolkit is separate from this plan.
 * Settings are JSON the shell stores beside the user data directory.
 */

export type DesktopSettings = {
  width: number;
  height: number;
  maximized: boolean;
  lastProject: string;
};

export function defaultSettings(): DesktopSettings {
  return { width: 1280, height: 800, maximized: false, lastProject: "" };
}

export function settingsError(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Settings are not an object.";
  const row = value as DesktopSettings;
  if (!Number.isSafeInteger(row.width) || row.width < 960 || row.width > 3840) return "Window width is out of range.";
  if (!Number.isSafeInteger(row.height) || row.height < 640 || row.height > 2160) return "Window height is out of range.";
  if (typeof row.maximized !== "boolean") return "Maximized flag is invalid.";
  if (typeof row.lastProject !== "string" || row.lastProject.length > 512) return "Last project path is invalid.";
  if (row.lastProject.includes("\0")) return "Last project path is invalid.";
  return undefined;
}

/** Ordered cleanup. Composition shutdown finishes before a package lease is released. */
export function shutdownPlan(open: { session: boolean; composition: boolean; server: boolean }): string[] {
  const steps: string[] = [];
  if (open.composition) steps.push("shutdown-composition");
  if (open.session) steps.push("release-session");
  if (open.server) steps.push("close-server");
  steps.push("quit");
  return steps;
}

export type ShutdownHooks = {
  shutdownComposition: () => Promise<void> | void;
  releaseSession: () => Promise<void> | void;
  closeServer: () => Promise<void> | void;
  quit: () => Promise<void> | void;
};

/** Runs the plan. A thrown step leaves every later step, including lease release, uncalled. */
export async function runShutdown(
  open: { session: boolean; composition: boolean; server: boolean },
  hooks: ShutdownHooks,
): Promise<string[]> {
  const plan = shutdownPlan(open);
  for (const step of plan) {
    if (step === "shutdown-composition") await hooks.shutdownComposition();
    else if (step === "release-session") await hooks.releaseSession();
    else if (step === "close-server") await hooks.closeServer();
    else if (step === "quit") await hooks.quit();
    else throw new Error("Unknown shutdown step.");
  }
  return plan;
}
