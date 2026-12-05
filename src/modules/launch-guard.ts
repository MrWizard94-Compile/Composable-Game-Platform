/**
 * What a failed runtime open must do with resources it already owns.
 * A shutdown failure keeps the composition. A release failure keeps the session id.
 */

export type LaunchHold = {
  compositionOpen: boolean;
  sessionHeld: boolean;
  releaseFailed: boolean;
  phase: "running" | "refused" | "release-failed";
  note: string;
};

export function afterLaunchFailure(
  reason: string,
  shutdown: "ok" | "throw" | "skipped",
  release: "ok" | "throw" | "skipped",
): LaunchHold {
  if (shutdown === "throw") {
    return {
      compositionOpen: true,
      sessionHeld: true,
      releaseFailed: true,
      phase: "release-failed",
      note: reason + " Shutdown failed. The composition and session were kept.",
    };
  }
  if (release === "throw") {
    return {
      compositionOpen: false,
      sessionHeld: true,
      releaseFailed: true,
      phase: "release-failed",
      note: reason + " Release failed. The session id was kept.",
    };
  }
  return {
    compositionOpen: false,
    sessionHeld: false,
    releaseFailed: false,
    phase: "refused",
    note: reason,
  };
}

/** Stop is enabled only while a composition or a stored session still needs cleanup. */
export function stopAvailable(open: { runtimeActive: boolean; quiesced: boolean; sessionHeld: boolean }): boolean {
  return (open.runtimeActive && !open.quiesced) || open.sessionHeld;
}
