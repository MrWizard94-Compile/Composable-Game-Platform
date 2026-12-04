import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CROSS_POLICY, createCrossBackend } from "../foundations/cross-backend.ts";
import { callService } from "../foundations/dispatch.ts";
import { compose, type ModulePackage } from "../foundations/host.ts";
import { captureSave, restoreSave } from "../foundations/save.ts";
import { createWasmBackend, type WasmBackend } from "../foundations/wasm-backend.ts";
import { seedLantern } from "./play.ts";
import {
  COURT_SIZE,
  LANTERN_START,
  PATROL,
  PLAYER_ID,
  WARDEN_ID,
  actor,
  cueFor,
  isBlocked,
  judge,
  patrolCell,
  stepBounds,
  stepHold,
  stepPatrol,
  stepPlayer,
  stepStill,
  type Actor,
  type CourtProposal,
  type Drive,
} from "./play-rules.ts";
import { packagesFor } from "./registry.ts";
import { advanceSimulation, readSimulation, type SimDrive } from "./sim.ts";

const LANTERN = [
  "org.cgp.sim-core",
  "org.cgp.sim-ledger",
  "org.cgp.sim-bound",
  "org.cgp.sim-witness",
  "org.cgp.play-core",
  "org.cgp.play-court",
  "org.cgp.play-patrol",
  "org.cgp.play-tone",
] as const;

const STILL = LANTERN.map((id) => (id === "org.cgp.play-patrol" ? "org.cgp.play-still" : id));
const SILENT = LANTERN.filter((id) => id !== "org.cgp.play-tone");
const CLASH = [...LANTERN.slice(0, -1), "org.cgp.play-still", "org.cgp.play-tone"];

function messages(result: { diagnostics: Array<{ message: string }> }): string {
  return result.diagnostics.map((item) => item.message).join("\n");
}

async function open(packages: readonly ModulePackage[], wasm: WasmBackend, profileName: string) {
  const result = await compose(packages, { backend: createCrossBackend(wasm), policy: CROSS_POLICY, profileName });
  return result;
}

function drive(vx: number, vy: number): Drive {
  return { id: PLAYER_ID, vx, vy };
}

function pure(entities: readonly Actor[], tick: number, input: Drive | undefined, motion: "patrol" | "still"): Actor[] {
  const proposal: CourtProposal = {
    tick,
    delta: 1,
    inputs: input ? [input] : [],
    entities: entities.map((item) => ({ ...item })),
    commands: [],
  };
  let next = stepPlayer(proposal);
  next = motion === "patrol" ? stepPatrol(next) : stepStill(next);
  next = {
    ...next,
    commands: next.commands.map((command) => ({
      ...command,
      x: Math.min(1000, Math.max(0, command.x)),
      y: Math.min(1000, Math.max(0, command.y)),
    })),
  };
  next = stepBounds(next);
  next = stepHold(next);
  return next.commands.map((command) => ({ id: command.id, x: command.x, y: command.y }));
}

function key(entities: readonly Actor[], tick: number): string {
  return (tick % PATROL.length) + "|" + [...entities].map((item) => item.id + ":" + item.x + "," + item.y).sort().join(";");
}

const MOVES: Drive[] = [drive(0, -1), drive(0, 1), drive(-1, 0), drive(1, 0), drive(0, 0)];

function findWin(): Drive[] {
  type Node = { entities: Actor[]; tick: number; path: Drive[] };
  const start = LANTERN_START.map((item) => ({ ...item }));
  const queue: Node[] = [{ entities: start, tick: 0, path: [] }];
  const seen = new Set<string>([key(start, 0)]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    if (current.path.length >= 48) continue;
    for (const input of MOVES) {
      let entities: Actor[];
      try {
        entities = pure(current.entities, current.tick + 1, input, "patrol");
      } catch {
        continue;
      }
      const phase = judge(entities).phase;
      const path = [...current.path, input];
      if (phase === "win") return path;
      if (phase === "lose") continue;
      const stamp = key(entities, current.tick + 1);
      if (seen.has(stamp)) continue;
      seen.add(stamp);
      queue.push({ entities, tick: current.tick + 1, path });
    }
  }
  throw new Error("No Lantern Court win was found within 48 steps.");
}

describe("Lantern Court", () => {
  it("keeps the patrol on open cells and the shelf off the board", () => {
    assert.equal(COURT_SIZE, 7);
    for (const cell of PATROL) assert.equal(isBlocked(cell.x, cell.y), false, cell.x + "," + cell.y);
    assert.equal(patrolCell(1).x, 5);
    assert.equal(patrolCell(1).y, 4);
    assert.equal(isBlocked(100, 0), false);
    assert.equal(isBlocked(1, 0), true);
  });

  it("plays a won game through the ledger, then refuses another step", async () => {
    const path = findWin();
    const wasm = createWasmBackend({ maxHookMs: 1000, maxMemoryBytes: 65536, maxBinaryBytes: 65536 });
    try {
      const result = await open(packagesFor(LANTERN), wasm, "lantern");
      assert.equal(result.runtimeActive, true, messages(result));
      assert.equal((await seedLantern(result)).ok, true);
      let entities = LANTERN_START.map((item) => ({ ...item }));
      for (let index = 0; index < path.length; index += 1) {
        const input = path[index];
        if (!input) throw new Error("missing drive");
        const step = await advanceSimulation(result, { tick: index + 1, delta: 1, inputs: [input] });
        if (!step.ok) assert.fail(step.reason);
        entities = pure(entities, index + 1, input, "patrol");
        assert.deepEqual(step.entities, entities);
        assert.equal(step.stages.some((stage) => stage.moduleId === "org.cgp.sim-bound" && stage.ok), true);
      }
      const done = await readSimulation(result);
      if (!done.ok) assert.fail(done.reason);
      assert.equal(judge(done.state.entities).phase, "win");
      const extra = await advanceSimulation(result, { tick: path.length + 1, delta: 1, inputs: [] });
      assert.equal(extra.ok, false);
      if (extra.ok) return;
      assert.match(extra.reason, /already decided/);
      const held = await readSimulation(result);
      if (!held.ok) assert.fail(held.reason);
      assert.equal(held.state.tick, path.length);
      assert.deepEqual(held.state.entities, entities);
      await result.shutdown();
    } finally {
      await wasm.dispose();
    }
  });

  it("replaces the warden, removes tone, and refuses two motions", async () => {
    const wasm = createWasmBackend({ maxHookMs: 1000, maxMemoryBytes: 65536, maxBinaryBytes: 65536 });
    try {
      const still = await open(packagesFor(STILL), wasm, "lantern-still");
      assert.equal(still.runtimeActive, true, messages(still));
      assert.equal((await seedLantern(still)).ok, true);
      const stepped = await advanceSimulation(still, { tick: 1, delta: 1, inputs: [] });
      if (!stepped.ok) assert.fail(stepped.reason);
      assert.deepEqual(actor(stepped.entities, WARDEN_ID), { id: WARDEN_ID, x: 5, y: 5 });
      await still.shutdown();

      const silent = await open(packagesFor(SILENT), wasm, "lantern-silent");
      assert.equal(silent.runtimeActive, true, messages(silent));
      assert.equal((await seedLantern(silent)).ok, true);
      const quiet = await advanceSimulation(silent, { tick: 1, delta: 1, inputs: [drive(1, 0)] });
      if (!quiet.ok) assert.fail(quiet.reason);
      const tone = await callService(silent, "play.tone", { cue: "step" });
      assert.equal(tone.ok, false);
      await silent.shutdown();

      const clash = await open(packagesFor([...CLASH]), wasm, "lantern-clash");
      assert.equal(clash.runtimeActive, false);
      assert.ok(clash.diagnostics.some((item) => item.code === "slot.conflict" && item.message.includes("play.motion")));
      await clash.shutdown();
    } finally {
      await wasm.dispose();
    }
  });

  it("saves and restores the court, and a wall does not move the player", async () => {
    const wasm = createWasmBackend({ maxHookMs: 1000, maxMemoryBytes: 65536, maxBinaryBytes: 65536 });
    try {
      const result = await open(packagesFor(LANTERN), wasm, "lantern");
      assert.equal((await seedLantern(result)).ok, true);
      const bumped = await advanceSimulation(result, { tick: 1, delta: 1, inputs: [drive(-1, 0)] });
      if (!bumped.ok) assert.fail(bumped.reason);
      assert.deepEqual(actor(bumped.entities, PLAYER_ID), { id: PLAYER_ID, x: 1, y: 1 });
      assert.equal(cueFor(LANTERN_START, bumped.entities, drive(-1, 0)), "bump");
      const walked = await advanceSimulation(result, { tick: 2, delta: 1, inputs: [drive(1, 0)] });
      if (!walked.ok) assert.fail(walked.reason);
      const saved = await captureSave(result);
      assert.equal(saved.ok, true);
      const resumed = await open(packagesFor(LANTERN), wasm, "lantern");
      const applied = await restoreSave(resumed, saved.document);
      assert.equal(applied.ok, true, applied.notices.map((item) => item.message).join("\n"));
      const read = await readSimulation(resumed);
      if (!read.ok) assert.fail(read.reason);
      assert.deepEqual(read.state.entities, walked.entities);
      assert.equal(read.state.tick, 2);
      const tone = await callService(result, "play.tone", { cue: "bump" });
      assert.equal(tone.ok, true);
      assert.deepEqual(tone.output, { cue: "bump", hz: 130, ms: 90 });
      await result.shutdown();
      await resumed.shutdown();
    } finally {
      await wasm.dispose();
    }
  });

  it("steps the patrol court many times without growing the ledger", async () => {
    const wasm = createWasmBackend({ maxHookMs: 1000, maxMemoryBytes: 65536, maxBinaryBytes: 65536 });
    try {
      const result = await open(packagesFor(LANTERN), wasm, "lantern");
      assert.equal((await seedLantern(result)).ok, true);
      const started = performance.now();
      for (let tick = 1; tick <= 200; tick += 1) {
        const input: SimDrive = { id: PLAYER_ID, vx: tick % 2 === 0 ? 1 : -1, vy: 0 };
        const step = await advanceSimulation(result, { tick, delta: 1, inputs: [input] });
        if (!step.ok) assert.fail(tick + " " + step.reason);
        assert.equal(step.entities.length, LANTERN_START.length);
      }
      const elapsed = performance.now() - started;
      console.log("LANTERN_STEPS_MS " + elapsed.toFixed(1));
      assert.ok(elapsed < 5000, "200 steps took " + elapsed.toFixed(1) + " ms");
      await result.shutdown();
    } finally {
      await wasm.dispose();
    }
  });
});
