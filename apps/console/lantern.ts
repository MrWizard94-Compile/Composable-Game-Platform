import { COURT_SIZE, LAMP_IDS, actor, isBlocked, isShelf, type Actor } from "../../src/modules/play-rules.ts";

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
  const context = canvas.getContext("2d");
  if (!context) return;
  const width = canvas.width;
  const cell = Math.floor(width / COURT_SIZE);
  context.clearRect(0, 0, width, width);
  context.fillStyle = COLORS.grid;
  context.fillRect(0, 0, width, width);
  for (let y = 0; y < COURT_SIZE; y += 1) {
    for (let x = 0; x < COURT_SIZE; x += 1) {
      context.fillStyle = isBlocked(x, y) ? COLORS.wall : COLORS.floor;
      context.fillRect(x * cell + 1, y * cell + 1, cell - 2, cell - 2);
    }
  }
  if (!entities) return;
  const exit = actor(entities, "exit");
  if (exit && exit.x < COURT_SIZE) {
    context.fillStyle = COLORS.exit;
    context.fillRect(exit.x * cell + 6, exit.y * cell + 6, cell - 12, cell - 12);
  }
  for (const id of LAMP_IDS) {
    const lamp = actor(entities, id);
    if (!lamp || isShelf(lamp.x, lamp.y)) continue;
    context.fillStyle = COLORS.lamp;
    context.beginPath();
    context.arc(lamp.x * cell + cell / 2, lamp.y * cell + cell / 2, cell * 0.22, 0, Math.PI * 2);
    context.fill();
  }
  const warden = actor(entities, "warden");
  if (warden && warden.x < COURT_SIZE) {
    context.fillStyle = COLORS.warden;
    context.fillRect(warden.x * cell + 8, warden.y * cell + 8, cell - 16, cell - 16);
  }
  const player = actor(entities, "player");
  if (player && player.x < COURT_SIZE) {
    context.fillStyle = COLORS.player;
    context.beginPath();
    context.arc(player.x * cell + cell / 2, player.y * cell + cell / 2, cell * 0.28, 0, Math.PI * 2);
    context.fill();
  }
}

export const LANTERN_PROFILES = ["lantern", "lantern-still", "lantern-silent", "lantern-clash"] as const;

export function lanternCanPlay(profileId: string): boolean {
  return profileId === "lantern" || profileId === "lantern-still" || profileId === "lantern-silent";
}
