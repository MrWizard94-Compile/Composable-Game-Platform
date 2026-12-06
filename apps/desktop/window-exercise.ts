/**
 * One native-window sequence for the development check and the packaged smoke.
 * The requested content size must fit the work area and the window's own
 * minimum and maximum outer size. Foundations run 47595718312 on macOS asked
 * for 960x597. minHeight is 640 and the frame was 32, so the content floor is
 * 608. Electron kept 960x608. Run 47630531215 then reached 1024x645 and
 * reported maximized, because that outer size is the whole work area.
 * Run 47591268145 on Windows restored 960x607 after unmaximize; the target
 * is applied only after that size settles.
 */

export type ExercisedWindow = {
  getContentSize(): number[];
  getBounds(): { x: number; y: number; width: number; height: number };
  getMinimumSize(): number[];
  getMaximumSize(): number[];
  setContentSize(width: number, height: number): void;
  setPosition(x: number, y: number): void;
  isMinimized(): boolean;
  isMaximized(): boolean;
  minimize(): void;
  restore(): void;
  maximize(): void;
  unmaximize(): void;
  on(event: "resize", listener: () => void): void;
  removeListener(event: "resize", listener: () => void): void;
  once(event: "minimize" | "restore" | "maximize" | "unmaximize", listener: () => void): void;
};

export type WorkScreen = {
  getDisplayMatching(bounds: { x: number; y: number; width: number; height: number }): {
    workArea: { x: number; y: number; width: number; height: number };
  };
};

export type WindowExerciseResult = {
  minimized: boolean;
  maximized: boolean;
  restored: boolean;
  width: number;
  height: number;
  targetWidth: number;
  targetHeight: number;
  shrinkWidth: number;
  shrinkHeight: number;
  work: { x: number; y: number; width: number; height: number };
  frameWidth: number;
  frameHeight: number;
};

export function fitContentSize(
  work: { width: number; height: number },
  frame: { width: number; height: number },
  minimumOuter: { width: number; height: number },
  maximumOuter: { width: number; height: number } | undefined,
  preferred: { width: number; height: number },
): { width: number; height: number } {
  const minWidth = minimumOuter.width > 0 ? Math.max(1, Math.floor(minimumOuter.width - frame.width)) : 1;
  const minHeight = minimumOuter.height > 0 ? Math.max(1, Math.floor(minimumOuter.height - frame.height)) : 1;
  let maxWidth = Math.max(1, Math.floor(work.width - frame.width));
  let maxHeight = Math.max(1, Math.floor(work.height - frame.height));
  if (maximumOuter && maximumOuter.width > 0) maxWidth = Math.min(maxWidth, Math.floor(maximumOuter.width - frame.width));
  if (maximumOuter && maximumOuter.height > 0) maxHeight = Math.min(maxHeight, Math.floor(maximumOuter.height - frame.height));
  if (minWidth > maxWidth || minHeight > maxHeight) {
    throw new Error("minimum window " + minimumOuter.width + "x" + minimumOuter.height
      + " does not fit work=" + work.width + "x" + work.height
      + " frame=" + frame.width + "x" + frame.height);
  }
  return {
    width: Math.min(maxWidth, Math.max(minWidth, Math.floor(preferred.width))),
    height: Math.min(maxHeight, Math.max(minHeight, Math.floor(preferred.height))),
  };
}

export async function exerciseDesktopWindow(
  window: ExercisedWindow,
  screen: WorkScreen,
  options: { requireWindowManager: boolean },
): Promise<WindowExerciseResult> {
  if (window.isMaximized()) {
    await onceEvent(window, "unmaximize", () => window.unmaximize());
    await waitUntilSettled(window, "unmaximize before the first fit");
  }
  const work = screen.getDisplayMatching(window.getBounds()).workArea;
  window.setPosition(work.x, work.y);
  const frame = frameOf(window);
  const limits = outerLimits(window);
  const target = fitContentSize(work, frame, limits.minimum, limits.maximum, {
    width: Math.min(1100, work.width - frame.width),
    height: Math.min(720, work.height - frame.height),
  });
  await setContent(window, target.width, target.height, work, frame);
  if (!options.requireWindowManager) {
    const size = round(window.getContentSize());
    return {
      minimized: false,
      maximized: false,
      restored: !window.isMinimized() && !window.isMaximized(),
      width: size[0] ?? 0,
      height: size[1] ?? 0,
      targetWidth: target.width,
      targetHeight: target.height,
      shrinkWidth: target.width,
      shrinkHeight: target.height,
      work,
      frameWidth: frame.width,
      frameHeight: frame.height,
    };
  }
  const shrink = fitContentSize(work, frame, limits.minimum, limits.maximum, {
    width: Math.min(960, work.width - frame.width - 48),
    height: Math.min(640, work.height - frame.height - 48),
  });
  await setContent(window, shrink.width, shrink.height, work, frame);
  await onceEvent(window, "minimize", () => window.minimize());
  if (!window.isMinimized()) throw new Error("minimize event fired but the window did not stay minimized");
  await onceEvent(window, "restore", () => window.restore());
  await onceEvent(window, "maximize", () => window.maximize());
  if (!window.isMaximized()) throw new Error("maximize event fired but the window did not stay maximized");
  await onceEvent(window, "unmaximize", () => window.unmaximize());
  await waitUntilSettled(window, "restored bounds after unmaximize");
  await setContent(window, target.width, target.height, work, frame);
  await delay(50);
  const stuck = round(window.getContentSize());
  const fillsWork = stuck[0] === target.width && stuck[1] === target.height
    && stuck[0] + frame.width === work.width && stuck[1] + frame.height === work.height;
  if (stuck[0] !== target.width || stuck[1] !== target.height || window.isMinimized() || (window.isMaximized() && !fillsWork)) {
    throw new Error("content size " + stuck.join("x") + " != " + target.width + "x" + target.height
      + " work=" + work.width + "x" + work.height
      + " frame=" + frame.width + "x" + frame.height
      + " minimized=" + String(window.isMinimized())
      + " maximized=" + String(window.isMaximized()));
  }
  return {
    minimized: true,
    maximized: true,
    restored: true,
    width: stuck[0] ?? 0,
    height: stuck[1] ?? 0,
    targetWidth: target.width,
    targetHeight: target.height,
    shrinkWidth: shrink.width,
    shrinkHeight: shrink.height,
    work,
    frameWidth: frame.width,
    frameHeight: frame.height,
  };
}

function outerLimits(window: ExercisedWindow): {
  minimum: { width: number; height: number };
  maximum: { width: number; height: number };
} {
  const minimum = round(window.getMinimumSize());
  const maximum = round(window.getMaximumSize());
  return {
    minimum: { width: minimum[0] ?? 0, height: minimum[1] ?? 0 },
    maximum: { width: maximum[0] ?? 0, height: maximum[1] ?? 0 },
  };
}

function frameOf(window: ExercisedWindow): { width: number; height: number } {
  const content = window.getContentSize();
  const bounds = window.getBounds();
  return {
    width: Math.max(0, bounds.width - (content[0] ?? 0)),
    height: Math.max(0, bounds.height - (content[1] ?? 0)),
  };
}

function round(size: number[]): number[] {
  return [Math.round(size[0] ?? 0), Math.round(size[1] ?? 0)];
}

async function setContent(
  window: ExercisedWindow,
  width: number,
  height: number,
  work: { width: number; height: number },
  frame: { width: number; height: number },
): Promise<void> {
  window.setContentSize(width, height);
  const matched = await waitUntil(1200, () => {
    const size = round(window.getContentSize());
    return size[0] === width && size[1] === height;
  });
  if (!matched) {
    const size = round(window.getContentSize());
    throw new Error("content size " + size.join("x") + " != " + width + "x" + height
      + " work=" + work.width + "x" + work.height
      + " frame=" + frame.width + "x" + frame.height
      + " minimized=" + String(window.isMinimized())
      + " maximized=" + String(window.isMaximized()));
  }
}

async function waitUntilSettled(window: ExercisedWindow, label: string): Promise<void> {
  let last = "";
  let stable = 0;
  const matched = await waitUntil(3000, () => {
    if (window.isMaximized() || window.isMinimized()) {
      stable = 0;
      last = "";
      return false;
    }
    const now = round(window.getContentSize()).join("x");
    if (now === last) stable += 1;
    else {
      stable = 0;
      last = now;
    }
    return stable >= 2;
  });
  if (!matched) {
    const size = round(window.getContentSize());
    throw new Error(label + " did not settle at " + size.join("x")
      + " minimized=" + String(window.isMinimized())
      + " maximized=" + String(window.isMaximized())
      + " bounds=" + JSON.stringify(window.getBounds()));
  }
}

function onceEvent(window: ExercisedWindow, event: "minimize" | "restore" | "maximize" | "unmaximize", action: () => void): Promise<void> {
  return new Promise((resolveEvent, rejectEvent) => {
    const timer = setTimeout(() => {
      const size = window.getContentSize();
      rejectEvent(new Error(event + " event did not arrive"
        + " minimized=" + String(window.isMinimized())
        + " maximized=" + String(window.isMaximized())
        + " size=" + size.join("x")
        + " bounds=" + JSON.stringify(window.getBounds())));
    }, 5000);
    window.once(event, () => {
      clearTimeout(timer);
      resolveEvent();
    });
    action();
  });
}

async function waitUntil(timeoutMs: number, predicate: () => boolean): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started <= timeoutMs) {
    if (predicate()) return true;
    await delay(20);
  }
  return false;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
