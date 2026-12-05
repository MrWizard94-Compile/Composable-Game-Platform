import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CROSS_POLICY, createCrossBackend } from "../foundations/cross-backend.ts";
import { callService } from "../foundations/dispatch.ts";
import { compose } from "../foundations/host.ts";
import { captureSave, restoreSave } from "../foundations/save.ts";
import { createWasmBackend } from "../foundations/wasm-backend.ts";
import { IN_PROCESS_POLICY } from "../foundations/backend.ts";
import { frameError, projectFrame } from "./frame.ts";
import { occupancyFrame } from "./present.ts";
import { aabbError, stepAabb } from "./physics-aabb.ts";
import { clockError, clockIntervalMs } from "./schedule.ts";
import { packagesFor } from "./registry.ts";
import { advanceSimulation, seedSimulation } from "./sim.ts";
import { resourcePathError } from "../../scripts/console-api.ts";

const LANTERN = [
  "org.cgp.runtime-shell",
  "org.cgp.sim-core",
  "org.cgp.sim-ledger",
  "org.cgp.sim-bound",
  "org.cgp.sim-witness",
  "org.cgp.play-core",
  "org.cgp.play-court",
  "org.cgp.play-patrol",
  "org.cgp.play-runtime",
  "org.cgp.play-tone",
];
const DRILL = [
  "org.cgp.runtime-shell",
  "org.cgp.sim-core",
  "org.cgp.sim-ledger",
  "org.cgp.sim-bound",
  "org.cgp.sim-witness",
  "org.cgp.drill-core",
  "org.cgp.drill-move",
  "org.cgp.drill-runtime",
  "org.cgp.present-tone",
];

describe("frame, clock, and bounded physics", () => {
  it("rejects a bad frame and projects a camera without sorting glyphs by kind", () => {
    assert.equal(frameError({ width: 0, height: 10, camera: { x: 0, y: 0, zoom: 1 }, ops: [] }), "Frame width is out of range.");
    const projected = projectFrame({
      width: 100,
      height: 100,
      camera: { x: 10, y: 0, zoom: 2 },
      ops: [
        { kind: "rect", x: 10, y: 4, w: 2, h: 2, fill: "#112233", layer: 2 },
        { kind: "disc", x: 10, y: 4, r: 1, fill: "#445566", layer: 2 },
        { kind: "rect", x: 1, y: 1, w: 1, h: 1, fill: "#778899", layer: 2, visible: false },
      ],
    });
    assert.equal(projected.length, 2);
    assert.equal(projected[0]?.kind, "rect");
    assert.equal(projected[0] && "px" in projected[0] ? projected[0].px : 0, 0);
    assert.equal(projected[1]?.kind, "disc");
  });

  it("reproduces the occupancy cell centers the console pixels check", () => {
    const frame = occupancyFrame(7, 420, () => false, [
      { x: 1, y: 1, fill: "#7ee0ff", shape: "disc", inset: 0, radiusRatio: 0.28 },
      { x: 5, y: 5, fill: "#d45d5d", shape: "rect", inset: 8, radiusRatio: 0 },
    ], { wall: "#132337", floor: "#16324a", grid: "#0b1220" });
    const player = frame.ops.find((op) => op.kind === "disc");
    const warden = frame.ops.find((op) => op.kind === "rect" && op.fill === "#d45d5d");
    assert.equal(player && player.kind === "disc" ? player.x : 0, 90);
    assert.equal(player && player.kind === "disc" ? player.y : 0, 90);
    assert.ok(warden && warden.kind === "rect" && warden.x <= 330 && warden.x + warden.w >= 330);
    assert.ok(warden && warden.kind === "rect" && warden.y <= 330 && warden.y + warden.h >= 330);
  });

  it("steps dt 1, separates a solid, and leaves a trigger in place", () => {
    assert.equal(aabbError([{ id: "a", x: 0, y: 0, w: 1, h: 1, vx: 0, vy: 0, solid: true, fixed: false }, { id: "a", x: 2, y: 2, w: 1, h: 1, vx: 0, vy: 0, solid: true, fixed: true }]), "Body ids must be unique.");
    assert.throws(() => stepAabb([], 2), /dt 1/);
    const stepped = stepAabb([
      { id: "boat", x: 0, y: 0, w: 10, h: 10, vx: 6, vy: 0, solid: true, fixed: false },
      { id: "rock", x: 12, y: 0, w: 10, h: 10, vx: 0, vy: 0, solid: true, fixed: true },
      { id: "dock", x: 4, y: 0, w: 4, h: 4, vx: 0, vy: 0, solid: false, fixed: true },
    ], 1);
    const boat = stepped.bodies.find((item) => item.id === "boat");
    assert.ok(boat);
    assert.ok(stepped.hits.some((hit) => hit.other === "dock" && hit.trigger));
    assert.ok(stepped.hits.some((hit) => hit.other === "rock" && !hit.trigger));
    assert.ok(boat && boat.x + boat.w <= 12);
  });

  it("does not invent a timer for a manual clock", () => {
    assert.equal(clockIntervalMs({ mode: "manual" }), undefined);
    assert.equal(clockIntervalMs({ mode: "fixed", hz: 10 }), 100);
    assert.equal(clockError({ mode: "fixed", hz: 0 }), "Fixed clock hz is out of range.");
  });
});

describe("runtime slots", () => {
  it("plays Lantern Court through runtime services and keeps play.tone", async () => {
    const backend = createWasmBackend();
    const result = await compose(packagesFor(LANTERN), { backend: createCrossBackend(backend), policy: CROSS_POLICY, profileName: "runtime-lantern" });
    assert.equal(result.runtimeActive, true, result.diagnostics.map((item) => item.message).join("\n"));
    const seeded = await callService(result, "runtime.seed", {});
    assert.equal(seeded.ok, true);
    const entities = (seeded.ok ? seeded.output as { entities?: Array<{ id: string; x: number; y: number }> } : {}).entities ?? [];
    for (const entity of entities) {
      const planted = await seedSimulation(result, entity);
      assert.equal(planted.ok, true, planted.ok ? "" : planted.reason);
    }
    const frame = await callService(result, "runtime.frame", { entities, tick: 0 });
    assert.equal(frame.ok, true);
    assert.equal(frameError(frame.ok ? frame.output : undefined), undefined);
    const acted = await callService(result, "runtime.act", { action: "north", tick: 0 });
    assert.equal(acted.ok, true);
    const sim = acted.ok ? (acted.output as { sim?: { tick: number; delta: number; inputs: Array<{ id: string; vx: number; vy: number }> } }).sim : undefined;
    assert.ok(sim);
    const step = await advanceSimulation(result, sim!);
    assert.equal(step.ok, true, step.ok ? "" : step.reason);
    const tone = await callService(result, "play.tone", { cue: "bump" });
    assert.equal(tone.ok, true);
    assert.equal((tone.ok ? tone.output as { hz?: number } : {}).hz, 130);
    const runtimeTone = await callService(result, "runtime.tone", { cue: "bump" });
    assert.equal((runtimeTone.ok ? runtimeTone.output as { hz?: number } : {}).hz, 130);
    await result.shutdown();
  });

  it("berthes Moorline, hulls on the rock, and restores the boat", async () => {
    const result = await compose(packagesFor(["org.cgp.runtime-shell", "org.cgp.moor-line"]), { policy: IN_PROCESS_POLICY, profileName: "moor" });
    assert.equal(result.runtimeActive, true, result.diagnostics.map((item) => item.message).join("\n"));
    assert.equal((await callService(result, "runtime.seed", {})).ok, true);
    const started = performance.now();
    let phase = "";
    for (let i = 0; i < 12 && phase !== "Berthed"; i += 1) {
      const acted = await callService(result, "runtime.act", { action: "east" });
      assert.equal(acted.ok, true, acted.ok ? "" : acted.reason);
      phase = String((await callService(result, "runtime.status", {})).ok ? ((await callService(result, "runtime.status", {})).output as { phase?: string }).phase : "");
    }
    const elapsed = performance.now() - started;
    assert.equal(phase, "Berthed");
    assert.ok(elapsed < 1000, "moor steps took " + elapsed);
    const win = await callService(result, "runtime.tone", { cue: "win" });
    const tone = win.ok ? win.output as { pcm?: number[]; sampleRate?: number } : {};
    assert.equal(tone.sampleRate, 8000);
    assert.ok(Array.isArray(tone.pcm) && tone.pcm.length > 0);
    const chart = await callService(result, "runtime.assets", {});
    const assets = chart.ok ? (chart.output as { assets?: Array<{ path?: string; text?: string }> }).assets : [];
    assert.equal(assets?.[0]?.path, "assets/chart.json");
    assert.match(assets?.[0]?.text ?? "", /moor/);
    const saved = await captureSave(result);
    assert.equal(saved.ok, true);
    await callService(result, "runtime.seed", {});
    const restored = await restoreSave(result, saved.ok ? saved.document : { foundationsApi: "1.0.0", profileName: "x", fingerprint: "x", slices: [] });
    assert.equal(restored.ok, true, restored.notices.map((item) => item.message).join(" "));
    const after = await callService(result, "runtime.status", {});
    assert.equal((after.ok ? after.output as { phase?: string } : {}).phase, "Berthed");
    await callService(result, "runtime.seed", {});
    let hulled = "";
    for (let i = 0; i < 12 && hulled !== "Hulled"; i += 1) {
      await callService(result, "runtime.act", { action: "south" });
      const status = await callService(result, "runtime.status", {});
      hulled = status.ok ? String((status.output as { phase?: string }).phase) : "";
    }
    assert.equal(hulled, "Hulled");
    await result.shutdown();
  });

  it("refuses two runtime.frame providers instead of picking a game", async () => {
    const backend = createWasmBackend();
    const result = await compose(packagesFor([...LANTERN, ...DRILL.filter((id) => id !== "org.cgp.runtime-shell")]), {
      backend: createCrossBackend(backend),
      policy: CROSS_POLICY,
      profileName: "two-frames",
    });
    assert.equal(result.runtimeActive, false);
    assert.match(result.diagnostics.map((item) => item.message).join("\n"), /runtime\.frame/);
    await result.shutdown();
  });
});

describe("stored resource paths", () => {
  it("refuses traversal and absolute resource paths", () => {
    assert.equal(resourcePathError("assets/chart.json"), undefined);
    assert.ok(resourcePathError("../secret"));
    assert.ok(resourcePathError("/etc/passwd"));
    assert.ok(resourcePathError("assets\\chart.json"));
    assert.ok(resourcePathError("C:/secret"));
  });
});
