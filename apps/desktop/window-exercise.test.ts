import assert from "node:assert/strict";
import test from "node:test";
import { exerciseDesktopWindow, fitContentSize, type ExercisedWindow } from "./window-exercise.ts";

test("the target content size is applied after Windows restores the pre-maximize bounds", async () => {
  const window = new DelayedRestoreWindow();
  const result = await exerciseDesktopWindow(window, {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1024, height: 720 } }),
  }, { requireWindowManager: true });
  assert.equal(result.targetWidth, 1008);
  assert.equal(result.targetHeight, 655);
  assert.deepEqual([result.width, result.height], [1008, 655]);
  assert.equal(result.shrinkWidth, 960);
  assert.equal(result.shrinkHeight, 607);
  assert.equal(result.minimized, true);
  assert.equal(result.maximized, true);
  assert.equal(result.restored, true);
  assert.equal(window.lateRestores, 1);
});

test("a minimum window height raises a shrink that would fall through the frame", async () => {
  const fitted = fitContentSize(
    { width: 1024, height: 677 },
    { width: 0, height: 32 },
    { width: 960, height: 640 },
    { width: 0, height: 0 },
    { width: 960, height: 597 },
  );
  assert.deepEqual(fitted, { width: 960, height: 608 });
  const window = new MinimumWindow();
  const result = await exerciseDesktopWindow(window, {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1024, height: 677 } }),
  }, { requireWindowManager: true });
  assert.equal(result.shrinkWidth, 960);
  assert.equal(result.shrinkHeight, 608);
  assert.deepEqual([result.targetWidth, result.targetHeight], [1024, 645]);
  assert.deepEqual([result.width, result.height], [1024, 645]);
  assert.equal(window.clamped, 0);
});

test("a fitted size that fills the work area may be reported maximized", async () => {
  const window = new WorkAreaZoomWindow();
  const result = await exerciseDesktopWindow(window, {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1024, height: 677 } }),
  }, { requireWindowManager: true });
  assert.deepEqual([result.width, result.height], [1024, 645]);
  assert.equal(window.maximized, true);
  assert.equal(result.shrinkHeight, 608);
});

class DelayedRestoreWindow implements ExercisedWindow {
  content = [800, 600];
  normal = [800, 600];
  frame = [16, 65];
  minimized = false;
  maximized = false;
  lateRestores = 0;
  private listeners = new Map<string, Set<() => void>>();

  getContentSize(): number[] {
    return [...this.content];
  }

  getBounds(): { x: number; y: number; width: number; height: number } {
    return { x: 0, y: 0, width: this.content[0]! + this.frame[0]!, height: this.content[1]! + this.frame[1]! };
  }

  getMinimumSize(): number[] {
    return [960, 640];
  }

  getMaximumSize(): number[] {
    return [0, 0];
  }

  setContentSize(width: number, height: number): void {
    this.content = [width, height];
    this.normal = [width, height];
    this.emit("resize");
  }

  setPosition(): void {}

  isMinimized(): boolean {
    return this.minimized;
  }

  isMaximized(): boolean {
    return this.maximized;
  }

  minimize(): void {
    this.minimized = true;
    this.emit("minimize");
  }

  restore(): void {
    this.minimized = false;
    this.emit("restore");
  }

  maximize(): void {
    this.maximized = true;
    this.content = [1008, 655];
    this.emit("maximize");
  }

  unmaximize(): void {
    const restoreWidth = this.normal[0] ?? 0;
    const restoreHeight = this.normal[1] ?? 0;
    this.maximized = false;
    this.emit("unmaximize");
    setTimeout(() => {
      this.lateRestores += 1;
      this.content = [restoreWidth, restoreHeight];
      this.emit("resize");
    }, 30);
  }

  on(event: "resize", listener: () => void): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }

  removeListener(event: "resize", listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  once(event: "minimize" | "restore" | "maximize" | "unmaximize", listener: () => void): void {
    const wrapped = () => {
      this.listeners.get(event)?.delete(wrapped);
      listener();
    };
    const set = this.listeners.get(event) ?? new Set();
    set.add(wrapped);
    this.listeners.set(event, set);
  }

  protected emit(event: string): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener();
  }
}

/** Electron keeps the outer window at minHeight. Content cannot be shorter than minHeight minus the frame. */
class MinimumWindow extends DelayedRestoreWindow {
  override frame = [0, 32];
  clamped = 0;

  override getMinimumSize(): number[] {
    return [960, 640];
  }

  override setContentSize(width: number, height: number): void {
    const minHeight = 640 - 32;
    const nextHeight = Math.max(minHeight, height);
    if (nextHeight !== height) this.clamped += 1;
    super.setContentSize(width, nextHeight);
  }

  override maximize(): void {
    this.maximized = true;
    this.content = [1024, 645];
    this.emit("maximize");
  }
}

/** macOS reports zoomed when the outer window equals the work area. */
class WorkAreaZoomWindow extends MinimumWindow {
  override setContentSize(width: number, height: number): void {
    super.setContentSize(width, height);
    const outerWidth = this.content[0]! + this.frame[0]!;
    const outerHeight = this.content[1]! + this.frame[1]!;
    this.maximized = outerWidth === 1024 && outerHeight === 677;
  }
}

import { desktopProfile } from "./profile.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("CMSP selects existing desktop profiles without moving data or overriding explicit roots", () => {
  const root = mkdtempSync(join(tmpdir(), "cmsp-profiles-"));
  try {
    for (const packaged of [true, false]) {
      assert.equal(desktopProfile(root, packaged, {}), undefined);
      const previous = join(root, packaged ? "CGP" : "composable-game-platform");
      mkdirSync(previous);
      const sentinel = join(previous, "settings.json");
      writeFileSync(sentinel, "{}");
      assert.equal(desktopProfile(root, packaged, {}), previous);
      assert.equal(desktopProfile(root, packaged, { CGP_DESKTOP_USER_DATA: "older" }), "older");
      assert.equal(desktopProfile(root, packaged, {
        CGP_DESKTOP_USER_DATA: "older", CMSP_DESKTOP_USER_DATA: "newer",
      }), "newer");
      assert.equal(readFileSync(sentinel, "utf8"), "{}");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
