import type { ModuleImplementation } from "../../foundations/host.ts";
import { occupancyFrame } from "../present.ts";
import {
  DRILL_SIZE,
  DRILL_START,
  RUNNER_ID,
  cueDrill,
  drillActor,
  drillBlocked,
  judgeDrill,
  type DrillActor,
  type DrillDrive,
} from "../drill-rules.ts";

const COLORS = {
  wall: "#1a1814",
  floor: "#2a2420",
  pit: "#6b2a2a",
  gate: "#2f6b45",
  runner: "#e39055",
  grid: "#12110f",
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

function entitiesOf(value: unknown): DrillActor[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entities: DrillActor[] = [];
  for (const item of value) {
    const row = asRecord(item);
    if (!row || typeof row.id !== "string" || typeof row.x !== "number" || typeof row.y !== "number") return undefined;
    entities.push({ id: row.id, x: row.x, y: row.y });
  }
  return entities;
}

function drillFrame(entities: readonly DrillActor[] | undefined) {
  const glyphs = [];
  if (entities) {
    const pit = drillActor(entities, "pit");
    if (pit) glyphs.push({ x: pit.x, y: pit.y, fill: COLORS.pit, shape: "rect" as const, inset: 10, radiusRatio: 0 });
    const gate = drillActor(entities, "gate");
    if (gate && !(pit && pit.x === gate.x && pit.y === gate.y)) {
      glyphs.push({ x: gate.x, y: gate.y, fill: COLORS.gate, shape: "rect" as const, inset: 8, radiusRatio: 0 });
    }
    const runner = drillActor(entities, "runner");
    if (runner) glyphs.push({ x: runner.x, y: runner.y, fill: COLORS.runner, shape: "disc" as const, inset: 0, radiusRatio: 0.28 });
  }
  return occupancyFrame(DRILL_SIZE, 420, drillBlocked, glyphs, { wall: COLORS.wall, floor: COLORS.floor, grid: COLORS.grid });
}

export const implementation: ModuleImplementation = {
  register(ctx) {
    ctx.contribute("runtime.seed", {
      id: "seed",
      payload() {
        return { entities: DRILL_START.map((item) => ({ ...item })) };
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
        if (!dir || typeof tick !== "number" || !Number.isSafeInteger(tick)) throw new Error("Runtime action is not a drill step.");
        const drive: DrillDrive = { id: RUNNER_ID, vx: dir.vx, vy: dir.vy };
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
        if (!before || !after) throw new Error("Observe is missing the drill.");
        const dir = DIRS[action];
        const drive: DrillDrive | undefined = dir ? { id: RUNNER_ID, vx: dir.vx, vy: dir.vy } : undefined;
        return { cue: cueDrill(before, after, drive) };
      },
    });
    ctx.contribute("runtime.frame", {
      id: "frame",
      payload(input: unknown) {
        return drillFrame(entitiesOf(asRecord(input)?.entities));
      },
    });
    ctx.contribute("runtime.status", {
      id: "status",
      payload(input: unknown) {
        const row = asRecord(input);
        const tick = typeof row?.tick === "number" && Number.isSafeInteger(row.tick) ? row.tick : 0;
        const entities = entitiesOf(row?.entities);
        if (!entities) return { phase: "Unread", detail: "Tick " + tick, terminal: true, title: "Gate Drill" };
        const judged = judgeDrill(entities);
        const phase = judged === "win" ? "Reached" : judged === "lose" ? "Pitted" : "Drilling";
        return { phase, detail: "Tick " + tick + " · gate", terminal: judged !== "play", title: "Gate Drill" };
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
        return { lines: ["Reach the gate.", "The pit is a loss. North from the start is a wall."] };
      },
    });
  },
};
