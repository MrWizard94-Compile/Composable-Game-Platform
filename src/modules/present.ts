/**
 * Shared presentation helpers. Foundations do not import this file.
 * Orthogonal steps are integer grid motion, not a physics engine.
 * The grid painter is occupancy drawing for a square board. It is not a renderer.
 */

import type { Frame, FrameOp } from "./frame.ts";

export function orthogonalDestination(
  x: number,
  y: number,
  vx: number,
  vy: number,
): { x: number; y: number } | undefined {
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !Number.isSafeInteger(vx) || !Number.isSafeInteger(vy)) {
    return undefined;
  }
  if (Math.abs(vx) + Math.abs(vy) !== 1 || Math.abs(vx) > 1 || Math.abs(vy) > 1) return undefined;
  return { x: x + vx, y: y + vy };
}

export type BoardGlyph = {
  x: number;
  y: number;
  fill: string;
  shape: "rect" | "disc";
  /** Pixel inset for a rectangle, ignored for a disc. */
  inset: number;
  /** Disc radius as a fraction of one cell. Ignored for a rectangle. */
  radiusRatio: number;
};

export function paintOccupancyGrid(
  canvas: HTMLCanvasElement,
  size: number,
  blocked: (x: number, y: number) => boolean,
  glyphs: readonly BoardGlyph[],
  colors: { wall: string; floor: string; grid: string },
): void {
  const context = canvas.getContext("2d");
  if (!context || !Number.isSafeInteger(size) || size <= 0) return;
  const width = canvas.width;
  const cell = Math.floor(width / size);
  if (cell <= 0) return;
  context.clearRect(0, 0, width, width);
  context.fillStyle = colors.grid;
  context.fillRect(0, 0, width, width);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      context.fillStyle = blocked(x, y) ? colors.wall : colors.floor;
      context.fillRect(x * cell + 1, y * cell + 1, cell - 2, cell - 2);
    }
  }
  for (const glyph of glyphs) {
    if (!Number.isSafeInteger(glyph.x) || !Number.isSafeInteger(glyph.y)) continue;
    if (glyph.x < 0 || glyph.y < 0 || glyph.x >= size || glyph.y >= size) continue;
    context.fillStyle = glyph.fill;
    if (glyph.shape === "disc") {
      const radius = Math.max(1, cell * glyph.radiusRatio);
      context.beginPath();
      context.arc(glyph.x * cell + cell / 2, glyph.y * cell + cell / 2, radius, 0, Math.PI * 2);
      context.fill();
    } else {
      const inset = glyph.inset;
      context.fillRect(glyph.x * cell + inset, glyph.y * cell + inset, Math.max(1, cell - inset * 2), Math.max(1, cell - inset * 2));
    }
  }
}

/**
 * Same cell math as `paintOccupancyGrid`, emitted as frame operations.
 * A game module can return this. The studio paints the frame and does not
 * know the board size or which cells are walls.
 */
export function occupancyFrame(
  size: number,
  canvas: number,
  blocked: (x: number, y: number) => boolean,
  glyphs: readonly BoardGlyph[],
  colors: { wall: string; floor: string; grid: string },
): Frame {
  const cell = Math.floor(canvas / size);
  const ops: FrameOp[] = [{ kind: "fill", color: colors.grid, layer: 0 }];
  if (Number.isSafeInteger(size) && size > 0 && cell > 0) {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        ops.push({
          kind: "rect",
          x: x * cell + 1,
          y: y * cell + 1,
          w: cell - 2,
          h: cell - 2,
          fill: blocked(x, y) ? colors.wall : colors.floor,
          layer: 1,
        });
      }
    }
    for (const glyph of glyphs) {
      if (!Number.isSafeInteger(glyph.x) || !Number.isSafeInteger(glyph.y)) continue;
      if (glyph.x < 0 || glyph.y < 0 || glyph.x >= size || glyph.y >= size) continue;
      if (glyph.shape === "disc") {
        ops.push({
          kind: "disc",
          x: glyph.x * cell + cell / 2,
          y: glyph.y * cell + cell / 2,
          r: Math.max(1, cell * glyph.radiusRatio),
          fill: glyph.fill,
          layer: 2,
        });
      } else {
        ops.push({
          kind: "rect",
          x: glyph.x * cell + glyph.inset,
          y: glyph.y * cell + glyph.inset,
          w: Math.max(1, cell - glyph.inset * 2),
          h: Math.max(1, cell - glyph.inset * 2),
          fill: glyph.fill,
          layer: 2,
        });
      }
    }
  }
  return { width: canvas, height: canvas, camera: { x: 0, y: 0, zoom: 1 }, ops };
}
