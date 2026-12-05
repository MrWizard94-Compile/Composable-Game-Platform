/**
 * Frame contract for a replaceable presenter.
 * Foundations do not import this file. A game returns these draw operations.
 * The studio applies them. It does not know which game produced them.
 */

export type FrameCamera = { x: number; y: number; zoom: number };

export type FrameOp =
  | { kind: "fill"; color: string; layer: number }
  | { kind: "rect"; x: number; y: number; w: number; h: number; fill: string; layer: number; rotation?: number; visible?: boolean }
  | { kind: "image"; asset: string; x: number; y: number; w: number; h: number; layer: number; rotation?: number; visible?: boolean }
  | { kind: "disc"; x: number; y: number; r: number; fill: string; layer: number; visible?: boolean };

export type Frame = {
  width: number;
  height: number;
  camera: FrameCamera;
  ops: FrameOp[];
};

const COLOR = /^#[0-9a-fA-F]{6}$/;
const ASSET = /^[a-z][a-z0-9-]{0,24}$/;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Reject a frame the studio should not draw. Returns the first problem. */
export function frameError(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Frame is not an object.";
  const frame = value as Frame;
  if (!Number.isSafeInteger(frame.width) || frame.width < 1 || frame.width > 4096) return "Frame width is out of range.";
  if (!Number.isSafeInteger(frame.height) || frame.height < 1 || frame.height > 4096) return "Frame height is out of range.";
  if (!frame.camera || !finite(frame.camera.x) || !finite(frame.camera.y) || !finite(frame.camera.zoom)) return "Frame camera is invalid.";
  if (frame.camera.zoom <= 0 || frame.camera.zoom > 8) return "Frame zoom is out of range.";
  if (!Array.isArray(frame.ops) || frame.ops.length > 4000) return "Frame operations are missing or too many.";
  for (const op of frame.ops) {
    if (!op || typeof op !== "object" || !finite(op.layer) || op.layer < 0 || op.layer > 100) return "Frame operation layer is invalid.";
    if (op.kind === "fill") {
      if (!COLOR.test(op.color)) return "Frame fill color is invalid.";
      continue;
    }
    if (op.kind === "rect") {
      if (!finite(op.x) || !finite(op.y) || !finite(op.w) || !finite(op.h) || op.w <= 0 || op.h <= 0) return "Frame rectangle is invalid.";
      if (!COLOR.test(op.fill)) return "Frame rectangle color is invalid.";
      if (op.rotation !== undefined && !finite(op.rotation)) return "Frame rotation is invalid.";
      continue;
    }
    if (op.kind === "image") {
      if (!ASSET.test(op.asset)) return "Frame image asset is invalid.";
      if (!finite(op.x) || !finite(op.y) || !finite(op.w) || !finite(op.h) || op.w <= 0 || op.h <= 0) return "Frame image is invalid.";
      if (op.rotation !== undefined && !finite(op.rotation)) return "Frame rotation is invalid.";
      continue;
    }
    if (op.kind === "disc") {
      if (!finite(op.x) || !finite(op.y) || !finite(op.r) || op.r <= 0) return "Frame disc is invalid.";
      if (!COLOR.test(op.fill)) return "Frame disc color is invalid.";
      continue;
    }
    return "Frame operation kind is unknown.";
  }
  return undefined;
}

export type ProjectedOp = FrameOp & { px: number; py: number };

/** Camera space. The studio painter uses this so games do not touch the canvas. */
export function projectFrame(frame: Frame): ProjectedOp[] {
  const zoom = frame.camera.zoom;
  return frame.ops.filter((op) => op.kind === "fill" || op.visible !== false).map((op) => {
    if (op.kind === "fill") return { ...op, px: 0, py: 0 };
    return {
      ...op,
      px: (op.x - frame.camera.x) * zoom,
      py: (op.y - frame.camera.y) * zoom,
      ...(op.kind === "rect" || op.kind === "image" ? { w: op.w * zoom, h: op.h * zoom } : {}),
      ...(op.kind === "disc" ? { r: op.r * zoom } : {}),
    };
  }).sort((a, b) => a.layer - b.layer);
}
