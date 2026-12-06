/**
 * One native-window sequence for the development check and the packaged smoke.
 * On Windows, unmaximize applies the saved normal bounds after the event.
 * Foundations run 47591268145 left CGP-portable.exe at 960x607, the size from
 * before maximize, instead of 1008x655. Setting the target size only after
 * that restored size has settled is the fix. This does not accept a different size.
 */

export type ExercisedWindow = {
  getContentSize(): number[];
  getBounds(): { x: number; y: number; width: number; height: number };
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
  work: { x: number; y: number; width: number; height: number };
  frameWidth: number;
  frameHeight: number;
};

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
  const targetWidth = Math.max(1, Math.min(1100, Math.floor(work.width - frame.width)));
  const targetHeight = Math.max(1, Math.min(720, Math.floor(work.height - frame.height)));
  await setContent(window, targetWidth, targetHeight, work, frame);
  if (!options.requireWindowManager) {
    const size = round(window.getContentSize());
    return {
      minimized: false,
      maximized: false,
      restored: !window.isMinimized() && !window.isMaximized(),
      width: size[0] ?? 0,
      height: size[1] ?? 0,
      targetWidth,
      targetHeight,
      work,
      frameWidth: frame.width,
      frameHeight: frame.height,
    };
  }
  const smallWidth = Math.min(960, Math.max(320, Math.floor(work.width - frame.width - 48)));
  const smallHeight = Math.min(640, Math.max(240, Math.floor(work.height - frame.height - 48)));
  await setContent(window, smallWidth, smallHeight, work, frame);
  await onceEvent(window, "minimize", () => window.minimize());
  if (!window.isMinimized()) throw new Error("minimize event fired but the window did not stay minimized");
  await onceEvent(window, "restore", () => window.restore());
  await onceEvent(window, "maximize", () => window.maximize());
  if (!window.isMaximized()) throw new Error("maximize event fired but the window did not stay maximized");
  await onceEvent(window, "unmaximize", () => window.unmaximize());
  await waitUntilSettled(window, "restored bounds after unmaximize");
  await setContent(window, targetWidth, targetHeight, work, frame);
  await delay(50);
  const stuck = round(window.getContentSize());
  if (stuck[0] !== targetWidth || stuck[1] !== targetHeight || window.isMaximized() || window.isMinimized()) {
    throw new Error("content size " + stuck.join("x") + " != " + targetWidth + "x" + targetHeight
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
    targetWidth,
    targetHeight,
    work,
    frameWidth: frame.width,
    frameHeight: frame.height,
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
