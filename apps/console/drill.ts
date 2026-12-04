import { DRILL_SIZE, drillActor, drillBlocked, type DrillActor } from "../../src/modules/drill-rules.ts";
import { paintOccupancyGrid, type BoardGlyph } from "../../src/modules/present.ts";

const COLORS = {
  wall: "#1a1814",
  floor: "#2a2420",
  pit: "#6b2a2a",
  gate: "#2f6b45",
  runner: "#e39055",
  grid: "#12110f",
};

export function paintDrill(canvas: HTMLCanvasElement, entities: readonly DrillActor[] | undefined): void {
  const glyphs: BoardGlyph[] = [];
  if (entities) {
    const pit = drillActor(entities, "pit");
    if (pit) glyphs.push({ x: pit.x, y: pit.y, fill: COLORS.pit, shape: "rect", inset: 10, radiusRatio: 0 });
    const gate = drillActor(entities, "gate");
    if (gate && !(pit && pit.x === gate.x && pit.y === gate.y)) {
      glyphs.push({ x: gate.x, y: gate.y, fill: COLORS.gate, shape: "rect", inset: 8, radiusRatio: 0 });
    }
    const runner = drillActor(entities, "runner");
    if (runner) glyphs.push({ x: runner.x, y: runner.y, fill: COLORS.runner, shape: "disc", inset: 0, radiusRatio: 0.28 });
  }
  paintOccupancyGrid(canvas, DRILL_SIZE, drillBlocked, glyphs, { wall: COLORS.wall, floor: COLORS.floor, grid: COLORS.grid });
}

export function drillCanPlay(profileId: string): boolean {
  return profileId === "drill";
}
