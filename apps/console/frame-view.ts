import { frameError, projectFrame, type Frame } from "../../src/modules/frame.ts";

/** Paints a frame. It does not know which module produced the operations. */
export function paintFrame(canvas: HTMLCanvasElement, frame: Frame | undefined): void {
  const context = canvas.getContext("2d");
  if (!context) return;
  if (!frame || frameError(frame)) {
    context.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  if (canvas.width !== frame.width) canvas.width = frame.width;
  if (canvas.height !== frame.height) canvas.height = frame.height;
  context.clearRect(0, 0, frame.width, frame.height);
  for (const op of projectFrame(frame)) {
    if (op.kind === "fill") {
      context.fillStyle = op.color;
      context.fillRect(0, 0, frame.width, frame.height);
      continue;
    }
    if (op.kind === "rect") {
      context.save();
      context.fillStyle = op.fill;
      if (op.rotation) {
        context.translate(op.px + op.w / 2, op.py + op.h / 2);
        context.rotate(op.rotation);
        context.fillRect(-op.w / 2, -op.h / 2, op.w, op.h);
      } else {
        context.fillRect(op.px, op.py, op.w, op.h);
      }
      context.restore();
      continue;
    }
    context.fillStyle = op.fill;
    context.beginPath();
    context.arc(op.px, op.py, op.r, 0, Math.PI * 2);
    context.fill();
  }
}
