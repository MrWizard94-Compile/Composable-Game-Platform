import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CROSS_POLICY, createCrossBackend } from "../foundations/cross-backend.ts";
import { callService } from "../foundations/dispatch.ts";
import { compose } from "../foundations/host.ts";
import { captureSave, restoreSave } from "../foundations/save.ts";
import { createWasmBackend } from "../foundations/wasm-backend.ts";
import { seedDrill } from "./drill.ts";
import {
  DRILL_START,
  RUNNER_ID,
  cueDrill,
  drillBlocked,
  judgeDrill,
  planDrillWin,
  stepDrill,
} from "./drill-rules.ts";
import { orthogonalDestination } from "./present.ts";
import { packagesFor } from "./registry.ts";
import { advanceSimulation, readSimulation } from "./sim.ts";

const DRILL = [
  "org.cgp.runtime-shell",
  "org.cgp.sim-core",
  "org.cgp.sim-ledger",
  "org.cgp.sim-bound",
  "org.cgp.sim-witness",
  "org.cgp.drill-core",
  "org.cgp.drill-move",
  "org.cgp.present-tone",
] as const;

function messages(result: { diagnostics: Array<{ message: string }> }): string {
  return result.diagnostics.map((item) => item.message).join("\n");
}

describe("Gate Drill", () => {
  it("shares orthogonal motion with Lantern Court and refuses a diagonal", () => {
    assert.deepEqual(orthogonalDestination(1, 1, 1, 0), { x: 2, y: 1 });
    assert.equal(orthogonalDestination(1, 1, 1, 1), undefined);
    assert.equal(drillBlocked(0, 1), true);
    assert.equal(drillBlocked(1, 1), false);
    const moved = stepDrill({
      tick: 1,
      delta: 1,
      inputs: [{ id: RUNNER_ID, vx: 1, vy: 0 }],
      entities: DRILL_START.map((item) => ({ ...item })),
      commands: [],
    });
    const runner = moved.commands.find((item) => item.id === RUNNER_ID);
    assert.deepEqual(runner, { op: "move", id: RUNNER_ID, x: 2, y: 1 });
  });

  it("wins on the gate, loses on the pit, and bumps a wall", async () => {
    const wasm = createWasmBackend({ maxHookMs: 1000, maxMemoryBytes: 65536, maxBinaryBytes: 65536 });
    try {
      const result = await compose(packagesFor(DRILL), { backend: createCrossBackend(wasm), policy: CROSS_POLICY, profileName: "drill" });
      assert.equal(result.runtimeActive, true, messages(result));
      assert.equal((await seedDrill(result)).ok, true);
      const started = performance.now();
      let entities = DRILL_START.map((item) => ({ ...item }));
      for (const [index, input] of planDrillWin().entries()) {
        const before = entities.map((item) => ({ ...item }));
        const step = await advanceSimulation(result, { tick: index + 1, delta: 1, inputs: [input] });
        assert.equal(step.ok, true, step.ok ? "" : step.reason);
        if (!step.ok) break;
        entities = step.entities;
        if (index < 3) assert.equal(judgeDrill(entities), "play");
        assert.equal(cueDrill(before, entities, input) === "bump", false);
      }
      assert.equal(judgeDrill(entities), "win");
      const tone = await callService(result, "present.tone", { cue: "win" });
      assert.equal(tone.ok, true);
      assert.deepEqual(tone.output, { cue: "win", hz: 784, ms: 240 });
      const refused = await advanceSimulation(result, { tick: 5, delta: 1, inputs: [{ id: RUNNER_ID, vx: 0, vy: -1 }] });
      assert.equal(refused.ok, false);
      const elapsed = performance.now() - started;
      console.log("DRILL_WIN_MS " + elapsed.toFixed(1));
      assert.ok(elapsed < 5000);

      const loss = await compose(packagesFor(DRILL), { backend: createCrossBackend(wasm), policy: CROSS_POLICY, profileName: "drill-loss" });
      assert.equal((await seedDrill(loss)).ok, true);
      const east = await advanceSimulation(loss, { tick: 1, delta: 1, inputs: [{ id: RUNNER_ID, vx: 1, vy: 0 }] });
      assert.equal(east.ok, true);
      const intoPit = await advanceSimulation(loss, { tick: 2, delta: 1, inputs: [{ id: RUNNER_ID, vx: 0, vy: 1 }] });
      assert.equal(intoPit.ok, true);
      if (intoPit.ok) assert.equal(judgeDrill(intoPit.entities), "lose");
      const bump = await compose(packagesFor(DRILL), { backend: createCrossBackend(wasm), policy: CROSS_POLICY, profileName: "drill-bump" });
      assert.equal((await seedDrill(bump)).ok, true);
      const north = await advanceSimulation(bump, { tick: 1, delta: 1, inputs: [{ id: RUNNER_ID, vx: 0, vy: -1 }] });
      assert.equal(north.ok, true);
      if (north.ok) {
        const runner = north.entities.find((item) => item.id === RUNNER_ID);
        assert.deepEqual(runner, { id: RUNNER_ID, x: 1, y: 1 });
        const saved = await captureSave(bump);
        assert.equal(saved.ok, true);
        const again = await advanceSimulation(bump, { tick: 2, delta: 1, inputs: [{ id: RUNNER_ID, vx: 1, vy: 0 }] });
        assert.equal(again.ok, true);
        const restored = await restoreSave(bump, saved.document);
        assert.equal(restored.ok, true);
        const read = await readSimulation(bump);
        assert.equal(read.ok, true);
        if (read.ok) assert.equal(read.state.tick, 1);
      }
      const low = await callService(bump, "present.tone", { cue: "bump" });
      assert.deepEqual(low.output, { cue: "bump", hz: 98, ms: 80 });
      await result.shutdown();
      await loss.shutdown();
      await bump.shutdown();
    } finally {
      await wasm.dispose();
    }
  });
});
