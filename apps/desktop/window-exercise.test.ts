import assert from "node:assert/strict";
import test from "node:test";
import { exerciseDesktopWindow, type ExercisedWindow } from "./window-exercise.ts";

test("the target content size is applied after Windows restores the pre-maximize bounds", async () => {
  const window = new DelayedRestoreWindow();
  const result = await exerciseDesktopWindow(window, {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1024, height: 720 } }),
  }, { requireWindowManager: true });
  assert.equal(result.targetWidth, 1008);
  assert.equal(result.targetHeight, 655);
  assert.deepEqual([result.width, result.height], [1008, 655]);
  assert.equal(result.minimized, true);
  assert.equal(result.maximized, true);
  assert.equal(result.restored, true);
  assert.equal(window.lateRestores, 1);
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

  private emit(event: string): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener();
  }
}
