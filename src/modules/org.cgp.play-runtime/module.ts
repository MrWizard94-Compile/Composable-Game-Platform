import type { ModuleImplementation } from "../../foundations/host.ts";
import { occupancyFrame } from "../present.ts";
import {
  COURT_SIZE,
  LAMP_IDS,
  LANTERN_START,
  PLAYER_ID,
  actor,
  cueFor,
  isBlocked,
  isShelf,
  judge,
  type Actor,
  type Drive,
} from "../play-rules.ts";

const COLORS = {
  wall: "#132337",
  floor: "#16324a",
  exit: "#1f6b4a",
  lamp: "#e6b450",
  player: "#7ee0ff",
  warden: "#d45d5d",
  grid: "#0b1220",
};

const DIRS: Record<string, { vx: number; vy: number }> = {
  north: { vx: 0, vy: -1 },
  south: { vx: 0, vy: 1 },
  west: { vx: -1, vy: 0 },
  east: { vx: 1, vy: 0 },
  wait: { vx: 0, vy: 0 },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function entitiesOf(value: unknown): Actor[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entities: Actor[] = [];
  for (const item of value) {
    const row = asRecord(item);
    if (!row || typeof row.id !== "string" || typeof row.x !== "number" || typeof row.y !== "number") return undefined;
    entities.push({ id: row.id, x: row.x, y: row.y });
  }
  return entities;
}

function courtFrame(entities: readonly Actor[] | undefined) {
  const glyphs = [];
  if (entities) {
    const exit = actor(entities, "exit");
    if (exit) glyphs.push({ x: exit.x, y: exit.y, fill: COLORS.exit, shape: "rect" as const, inset: 6, radiusRatio: 0 });
    for (const id of LAMP_IDS) {
      const lamp = actor(entities, id);
      if (!lamp || isShelf(lamp.x, lamp.y)) continue;
      glyphs.push({ x: lamp.x, y: lamp.y, fill: COLORS.lamp, shape: "disc" as const, inset: 0, radiusRatio: 0.22 });
    }
    const warden = actor(entities, "warden");
    if (warden) glyphs.push({ x: warden.x, y: warden.y, fill: COLORS.warden, shape: "rect" as const, inset: 8, radiusRatio: 0 });
    const player = actor(entities, "player");
    if (player) glyphs.push({ x: player.x, y: player.y, fill: COLORS.player, shape: "disc" as const, inset: 0, radiusRatio: 0.28 });
  }
  return occupancyFrame(COURT_SIZE, 420, isBlocked, glyphs, { wall: COLORS.wall, floor: COLORS.floor, grid: COLORS.grid });
}

export const implementation: ModuleImplementation = {
  register(ctx) {
    ctx.contribute("runtime.seed", {
      id: "seed",
      payload() {
        return { entities: LANTERN_START.map((item) => ({ ...item })) };
      },
    });
    ctx.contribute("runtime.bindings", {
      id: "bindings",
      payload() {
        return {
          actions: [
            { id: "north", label: "North" },
            { id: "west", label: "West" },
            { id: "south", label: "South" },
            { id: "east", label: "East" },
            { id: "wait", label: "Wait" },
          ],
          keys: {
            ArrowUp: "north",
            ArrowDown: "south",
            ArrowLeft: "west",
            ArrowRight: "east",
            w: "north",
            a: "west",
            s: "south",
            d: "east",
          },
          devices: ["keyboard", "button"],
        };
      },
    });
    ctx.contribute("runtime.act", {
      id: "act",
      payload(input: unknown) {
        const row = asRecord(input);
        const action = typeof row?.action === "string" ? row.action : "";
        const tick = row?.tick;
        const dir = DIRS[action];
        if (!dir || typeof tick !== "number" || !Number.isSafeInteger(tick)) throw new Error("Runtime action is not a court step.");
        const drive: Drive = { id: PLAYER_ID, vx: dir.vx, vy: dir.vy };
        return { sim: { tick: tick + 1, delta: 1, inputs: [drive] } };
      },
    });
    ctx.contribute("runtime.observe", {
      id: "observe",
      payload(input: unknown) {
        const row = asRecord(input);
        const before = entitiesOf(row?.before);
        const after = entitiesOf(row?.after);
        const action = typeof row?.action === "string" ? row.action : "";
        if (!before || !after) throw new Error("Observe is missing the court.");
        const dir = DIRS[action];
        const drive: Drive | undefined = dir ? { id: PLAYER_ID, vx: dir.vx, vy: dir.vy } : undefined;
        return { cue: cueFor(before, after, drive) };
      },
    });
    ctx.contribute("runtime.frame", {
      id: "frame",
      payload(input: unknown) {
        return courtFrame(entitiesOf(asRecord(input)?.entities));
      },
    });
    ctx.contribute("runtime.status", {
      id: "status",
      payload(input: unknown) {
        const row = asRecord(input);
        const tick = typeof row?.tick === "number" && Number.isSafeInteger(row.tick) ? row.tick : 0;
        const entities = entitiesOf(row?.entities);
        if (!entities) {
          return { phase: "Unread", detail: "Tick " + tick, terminal: true, title: "Lantern Court" };
        }
        const judged = judge(entities);
        const phase = judged.phase === "win" ? "Escaped" : judged.phase === "lose" ? "Caught" : "Playing";
        return {
          phase,
          detail: "Tick " + tick + " · lamps " + judged.collected + "/3",
          terminal: judged.phase !== "play",
          title: "Lantern Court",
        };
      },
    });
    ctx.contribute("runtime.clock", {
      id: "clock",
      payload() {
        return { mode: "manual" };
      },
    });
    ctx.contribute("runtime.assets", {
      id: "assets",
      payload() {
        return { assets: [] };
      },
    });
    ctx.contribute("runtime.panel", {
      id: "panel",
      payload() {
        return { lines: ["Collect three lamps, then stand on the exit.", "The warden moves unless a still policy replaced it."] };
      },
    });
  },
};
