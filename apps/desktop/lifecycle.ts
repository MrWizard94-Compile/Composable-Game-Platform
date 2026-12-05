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

/** Ordered cleanup. A step is omitted when that resource is not open. */
export function shutdownPlan(open: { session: boolean; composition: boolean; server: boolean }): string[] {
  const steps: string[] = [];
  if (open.session) steps.push("release-session");
  if (open.composition) steps.push("shutdown-composition");
  if (open.server) steps.push("close-server");
  steps.push("quit");
  return steps;
}
