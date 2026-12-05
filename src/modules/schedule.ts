/**
 * Caller-owned clock description. Foundations do not import this file.
 * `manual` means the studio must not start a timer. `fixed` is a hint the
 * studio may use only after the operator presses Resume.
 */

export type RuntimeClock = { mode: "manual" } | { mode: "fixed"; hz: number };

export function clockError(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return "Clock is not an object.";
  const clock = value as RuntimeClock;
  if (clock.mode === "manual") return undefined;
  if (clock.mode === "fixed") {
    if (!Number.isSafeInteger(clock.hz) || clock.hz < 1 || clock.hz > 30) return "Fixed clock hz is out of range.";
    return undefined;
  }
  return "Clock mode is unknown.";
}

/** Milliseconds between caller steps. Manual clocks do not tick themselves. */
export function clockIntervalMs(clock: RuntimeClock): number | undefined {
  if (clockError(clock)) return undefined;
  if (clock.mode === "manual") return undefined;
  return Math.round(1000 / clock.hz);
}

/**
 * How many fixed steps fit in `elapsedMs`. More than `maxSteps` is a stall:
 * the caller pauses and reports it. Those steps are not marked done.
 */
export function takeFixedSteps(elapsedMs: number, hz: number, maxSteps: number): { steps: number; stalled: boolean; consumedMs: number } {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) throw new Error("Elapsed time is invalid.");
  if (!Number.isSafeInteger(hz) || hz < 1 || hz > 30) throw new Error("Fixed clock hz is out of range.");
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 8) throw new Error("Step limit is out of range.");
  const interval = 1000 / hz;
  const raw = Math.floor(elapsedMs / interval);
  if (raw > maxSteps) return { steps: 0, stalled: true, consumedMs: 0 };
  return { steps: raw, stalled: false, consumedMs: raw * interval };
}

