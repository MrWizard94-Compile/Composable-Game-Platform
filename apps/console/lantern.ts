import { COURT_SIZE, LAMP_IDS, actor, isBlocked, isShelf, type Actor } from "../../src/modules/play-rules.ts";
import { paintOccupancyGrid, type BoardGlyph } from "../../src/modules/present.ts";

const COLORS = {
  wall: "#132337",
  floor: "#16324a",
  exit: "#1f6b4a",
  lamp: "#e6b450",
  player: "#7ee0ff",
  warden: "#d45d5d",
  grid: "#0b1220",
};

export function paintCourt(canvas: HTMLCanvasElement, entities: readonly Actor[] | undefined): void {
  const glyphs: BoardGlyph[] = [];
  if (entities) {
    const exit = actor(entities, "exit");
    if (exit) glyphs.push({ x: exit.x, y: exit.y, fill: COLORS.exit, shape: "rect", inset: 6, radiusRatio: 0 });
    for (const id of LAMP_IDS) {
      const lamp = actor(entities, id);
      if (!lamp || isShelf(lamp.x, lamp.y)) continue;
      glyphs.push({ x: lamp.x, y: lamp.y, fill: COLORS.lamp, shape: "disc", inset: 0, radiusRatio: 0.22 });
    }
    const warden = actor(entities, "warden");
    if (warden) glyphs.push({ x: warden.x, y: warden.y, fill: COLORS.warden, shape: "rect", inset: 8, radiusRatio: 0 });
    const player = actor(entities, "player");
    if (player) glyphs.push({ x: player.x, y: player.y, fill: COLORS.player, shape: "disc", inset: 0, radiusRatio: 0.28 });
  }
  paintOccupancyGrid(canvas, COURT_SIZE, isBlocked, glyphs, { wall: COLORS.wall, floor: COLORS.floor, grid: COLORS.grid });
}

export const LANTERN_PROFILES = ["lantern", "lantern-still", "lantern-silent", "lantern-clash"] as const;

export function lanternCanPlay(profileId: string): boolean {
  return profileId === "lantern" || profileId === "lantern-still" || profileId === "lantern-silent";
}
