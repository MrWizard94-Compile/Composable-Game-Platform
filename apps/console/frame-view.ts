import { frameError, projectFrame, type Frame } from "../../src/modules/frame.ts";

/** Paints a frame. It does not know which module produced the operations. Missing images are listed, not skipped silently. */
export function paintFrame(
  canvas: HTMLCanvasElement,
  frame: Frame | undefined,
  images?: ReadonlyMap<string, CanvasImageSource>,
): string[] {
  const missing: string[] = [];
  const context = canvas.getContext("2d");
  if (!context) return missing;
  if (!frame || frameError(frame)) {
    context.clearRect(0, 0, canvas.width, canvas.height);
    return missing;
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
    if (op.kind === "rect" || op.kind === "image") {
      context.save();
      const draw = (paint: () => void) => {
        if (op.rotation) {
          context.translate(op.px + op.w / 2, op.py + op.h / 2);
          context.rotate(op.rotation);
          context.translate(-op.w / 2, -op.h / 2);
        } else {
          context.translate(op.px, op.py);
        }
        paint();
      };
      if (op.kind === "image") {
        const image = images?.get(op.asset);
        if (!image) missing.push(op.asset);
        draw(() => {
          if (image) context.drawImage(image, 0, 0, op.w, op.h);
          else {
            context.fillStyle = "#c45cff";
            context.fillRect(0, 0, op.w, op.h);
          }
        });
      } else {
        context.fillStyle = op.fill;
        draw(() => context.fillRect(0, 0, op.w, op.h));
      }
      context.restore();
      continue;
    }
    context.fillStyle = op.fill;
    context.beginPath();
    context.arc(op.px, op.py, op.r, 0, Math.PI * 2);
    context.fill();
  }
  return missing;
}
