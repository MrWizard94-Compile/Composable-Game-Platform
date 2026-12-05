import type { LifecycleContext, ModuleImplementation } from "../../foundations/host.ts";
import chart from "./assets/chart.json" with { type: "json" };
import { stepAabb, type Aabb } from "../physics-aabb.ts";

type Phase = "underway" | "berthed" | "hulled";
type Boat = { x: number; y: number; vx: number; vy: number; phase: Phase };
type MoorState = { boat: Boat };

const DOCK = { x: 150, y: 36, w: 36, h: 20 };
const ROCK = { x: 16, y: 140, w: 24, h: 24 };

function fresh(): Boat {
  return { x: 20, y: 40, vx: 0, vy: 0, phase: "underway" };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function held(ctx: LifecycleContext): MoorState {
  const value = ctx.kept();
  if (!value || typeof value !== "object" || !("boat" in value)) throw new Error("Moorline has no composition state.");
  return value as MoorState;
}

function bodies(current: Boat): Aabb[] {
  return [
    { id: "boat", x: current.x, y: current.y, w: 28, h: 12, vx: current.vx, vy: current.vy, solid: true, fixed: false },
    { id: "dock", x: DOCK.x, y: DOCK.y, w: DOCK.w, h: DOCK.h, vx: 0, vy: 0, solid: false, fixed: true },
    { id: "rock", x: ROCK.x, y: ROCK.y, w: ROCK.w, h: ROCK.h, vx: 0, vy: 0, solid: true, fixed: true },
  ];
}

function phaseLabel(phase: Phase): string {
  if (phase === "berthed") return "Berthed";
  if (phase === "hulled") return "Hulled";
  return "Underway";
}

function winPcm(): number[] {
  const sampleRate = 8000;
  const pcm: number[] = [];
  for (let i = 0; i < 160; i += 1) pcm.push(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.2);
  return pcm;
}

function readBoat(saved: unknown): Boat {
  const row = asRecord(saved);
  const phase = row?.phase;
  if (!row || typeof row.x !== "number" || typeof row.y !== "number" || typeof row.vx !== "number" || typeof row.vy !== "number") {
    throw new Error("Moorline save is not a boat.");
  }
  if (phase !== "underway" && phase !== "berthed" && phase !== "hulled") throw new Error("Moorline save is not a boat.");
  return { x: row.x, y: row.y, vx: row.vx, vy: row.vy, phase };
}

export const implementation: ModuleImplementation = {
  register(ctx) {
    const state: MoorState = { boat: fresh() };
    ctx.keep(state);
    ctx.contribute("runtime.seed", {
      id: "seed",
      payload() {
        state.boat = fresh();
        return {};
      },
    });
    ctx.contribute("runtime.bindings", {
      id: "bindings",
      payload() {
        return {
          actions: [
            { id: "east", label: "East" },
            { id: "south", label: "South" },
          ],
          keys: { ArrowRight: "east", ArrowDown: "south", d: "east", s: "south" },
          devices: ["keyboard", "button"],
        };
      },
    });
    ctx.contribute("runtime.act", {
      id: "act",
      payload(input: unknown) {
        const boat = state.boat;
        const action = asRecord(input)?.action;
        if (boat.phase !== "underway") return { note: phaseLabel(boat.phase), cue: boat.phase === "berthed" ? "win" : "lose" };
        if (action !== "east" && action !== "south") throw new Error("Moorline action is unknown.");
        if (action === "east") boat.vx = Math.min(24, boat.vx + 10);
        else boat.vy = Math.min(24, boat.vy + 10);
        const stepped = stepAabb(bodies(boat), 1);
        const next = stepped.bodies.find((item) => item.id === "boat");
        if (!next) throw new Error("Moorline lost the boat.");
        boat.x = next.x;
        boat.y = next.y;
        boat.vx = Math.floor(boat.vx / 2);
        boat.vy = Math.floor(boat.vy / 2);
        if (stepped.hits.some((hit) => hit.other === "rock" && !hit.trigger)) boat.phase = "hulled";
        else if (stepped.hits.some((hit) => hit.other === "dock" && hit.trigger)) boat.phase = "berthed";
        const cue = boat.phase === "berthed" ? "win" : boat.phase === "hulled" ? "lose" : "step";
        return { cue, note: phaseLabel(boat.phase) + " · x " + Math.round(boat.x) };
      },
    });
    ctx.contribute("runtime.frame", {
      id: "frame",
      payload() {
        const boat = state.boat;
        return {
          width: 420,
          height: 240,
          camera: { x: 0, y: 0, zoom: 1 },
          ops: [
            { kind: "fill", color: "#143044", layer: 0 },
            { kind: "rect", x: DOCK.x, y: DOCK.y, w: DOCK.w, h: DOCK.h, fill: "#6b5344", layer: 1 },
            { kind: "rect", x: ROCK.x, y: ROCK.y, w: ROCK.w, h: ROCK.h, fill: "#2a2118", layer: 1 },
            { kind: "rect", x: boat.x, y: boat.y, w: 28, h: 12, fill: "#e7d7a1", layer: 2 },
          ],
        };
      },
    });
    ctx.contribute("runtime.status", {
      id: "status",
      payload() {
        const boat = state.boat;
        return {
          phase: phaseLabel(boat.phase),
          detail: "x " + Math.round(boat.x) + " · y " + Math.round(boat.y),
          terminal: boat.phase !== "underway",
          title: "Moorline",
        };
      },
    });
    ctx.contribute("runtime.tone", {
      id: "tone",
      payload(input: unknown) {
        const cue = asRecord(input)?.cue;
        if (cue === "win") return { cue, hz: 440, pcm: winPcm(), sampleRate: 8000, gain: 0.2, channel: "sfx" };
        if (cue === "lose") return { cue, hz: 70, ms: 280, channel: "sfx" };
        if (cue === "step") return { cue, hz: 196, ms: 50, channel: "sfx" };
        throw new Error("Moorline tone cue is unknown.");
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
        return {
          assets: [{ path: "assets/chart.json", kind: "data", label: "Moor chart", text: JSON.stringify(chart) }],
        };
      },
    });
    ctx.contribute("runtime.panel", {
      id: "panel",
      payload() {
        return { lines: ["East builds speed toward the dock.", "South drifts toward the rock.", "Water: " + chart.water] };
      },
    });
  },
  exportState(ctx) {
    const boat = held(ctx).boat;
    return { x: boat.x, y: boat.y, vx: boat.vx, vy: boat.vy, phase: boat.phase };
  },
  importState(ctx, saved: unknown) {
    held(ctx).boat = readBoat(saved);
  },
};
