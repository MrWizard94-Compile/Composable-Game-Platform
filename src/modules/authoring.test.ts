import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { callService } from "../foundations/dispatch.ts";
import { compose } from "../foundations/host.ts";
import { captureSave, restoreSave } from "../foundations/save.ts";
import { IN_PROCESS_POLICY } from "../foundations/backend.ts";
import { emptyMix, setPaused, startVoice, audibleGain } from "./audio-mix.ts";
import { actionFromGamepad } from "./input-map.ts";
import { afterLaunchFailure, stopAvailable } from "./launch-guard.ts";
import { stepWorld } from "./physics-aabb.ts";
import { packagesFor } from "./registry.ts";
import { editScene, historyOf, sceneError } from "./scene.ts";
import { takeFixedSteps } from "./schedule.ts";
import { defaultSettings, settingsError, shutdownPlan } from "../../apps/desktop/lifecycle.ts";

const MOOR = ["org.cgp.runtime-shell", "org.cgp.moor-line"];
const SCENE = ["org.cgp.runtime-shell", "org.cgp.scene-stage"];

describe("authoring systems", () => {
  it("keeps two Moorline compositions on separate boats", async () => {
    const first = await compose(packagesFor(MOOR), { policy: IN_PROCESS_POLICY, profileName: "moor-a" });
    const second = await compose(packagesFor(MOOR), { policy: IN_PROCESS_POLICY, profileName: "moor-b" });
    assert.equal((await callService(first, "runtime.seed", {})).ok, true);
    assert.equal((await callService(second, "runtime.seed", {})).ok, true);
    assert.equal((await callService(first, "runtime.act", { action: "east" })).ok, true);
    const moved = await callService(first, "runtime.status", {});
    const still = await callService(second, "runtime.status", {});
    const movedDetail = moved.ok ? (moved.output as { detail?: string }).detail : "";
    const stillDetail = still.ok ? (still.output as { detail?: string }).detail : "";
    assert.notEqual(movedDetail, stillDetail);
    assert.match(stillDetail ?? "", /x 20/);
    const saved = await captureSave(first);
    assert.equal(saved.ok, true);
    assert.equal((await callService(first, "runtime.seed", {})).ok, true);
    const restored = await restoreSave(first, saved.ok ? saved.document : { foundationsApi: "1.0.0", profileName: "x", fingerprint: "x", slices: [] });
    assert.equal(restored.ok, true, restored.notices.map((item) => item.message).join(" "));
    const again = await callService(first, "runtime.status", {});
    assert.equal((again.ok ? again.output as { detail?: string } : {}).detail, movedDetail);
    await first.shutdown();
    const third = await compose(packagesFor(MOOR), { policy: IN_PROCESS_POLICY, profileName: "moor-c" });
    assert.equal((await callService(third, "runtime.seed", {})).ok, true);
    const fresh = await callService(third, "runtime.status", {});
    assert.match((fresh.ok ? (fresh.output as { detail?: string }).detail : "") ?? "", /x 20/);
    const untouched = await callService(second, "runtime.status", {});
    assert.equal((untouched.ok ? untouched.output as { detail?: string } : {}).detail, stillDetail);
    await second.shutdown();
    await third.shutdown();
  });

  it("plays two scene documents without sharing objects", async () => {
    let history = editScene(historyOf(), "add");
    history = editScene(history, "body");
    const authored = history.current;
    assert.equal(sceneError(authored), undefined);
    const first = await compose(packagesFor(SCENE), { policy: IN_PROCESS_POLICY, profileName: "scene-a" });
    const second = await compose(packagesFor(SCENE), { policy: IN_PROCESS_POLICY, profileName: "scene-b" });
    assert.equal((await callService(first, "runtime.seed", { scene: authored })).ok, true);
    assert.equal((await callService(second, "runtime.seed", {})).ok, true);
    assert.equal((await callService(first, "runtime.act", { action: "step" })).ok, true);
    const moved = await callService(first, "runtime.status", {});
    const empty = await callService(second, "runtime.status", {});
    assert.match(String(moved.ok ? (moved.output as { detail?: string }).detail : ""), /Tick 1/);
    assert.match(String(empty.ok ? (empty.output as { detail?: string }).detail : ""), /0 objects/);
    const saved = await captureSave(first);
    assert.equal(saved.ok, true);
    await first.shutdown();
    const reopened = await compose(packagesFor(SCENE), { policy: IN_PROCESS_POLICY, profileName: "scene-c" });
    assert.equal((await callService(reopened, "runtime.seed", {})).ok, true);
    const restored = await restoreSave(reopened, saved.ok ? saved.document : { foundationsApi: "1.0.0", profileName: "x", fingerprint: "x", slices: [] });
    assert.equal(restored.ok, true, restored.notices.map((item) => item.message).join(" "));
    const status = await callService(reopened, "runtime.status", {});
    assert.match(String(status.ok ? (status.output as { detail?: string }).detail : ""), /Restored tick 1/);
    await second.shutdown();
    await reopened.shutdown();
  });

  it("undoes a scene edit and stalls a fixed clock instead of dropping steps", () => {
    const added = editScene(historyOf(), "add");
    assert.equal(added.current.entities.length, 1);
    assert.equal(added.selected, "object");
    const undone = editScene(added, "undo");
    assert.equal(undone.current.entities.length, 0);
    const redone = editScene(undone, "redo");
    assert.equal(redone.current.entities[0]?.transform.x, 48);
    assert.deepEqual(takeFixedSteps(300, 10, 4), { steps: 3, stalled: false, consumedMs: 300 });
    assert.deepEqual(takeFixedSteps(500, 10, 4), { steps: 0, stalled: true, consumedMs: 0 });
  });

  it("applies gravity once per step and refuses a mismatched collision mask", () => {
    const fall = stepWorld([{ id: "box", x: 0, y: 0, w: 8, h: 8, vx: 0, vy: 0, solid: true, fixed: false, gravity: true, layer: 1, mask: 1 }], 1, 1);
    assert.equal(fall.bodies[0]?.y, 1);
    assert.equal(fall.bodies[0]?.vy, 1);
    const filtered = stepWorld([
      { id: "mover", x: 0, y: 0, w: 10, h: 10, vx: 4, vy: 0, solid: true, fixed: false, gravity: false, layer: 1, mask: 1 },
      { id: "wall", x: 2, y: 0, w: 10, h: 10, vx: 0, vy: 0, solid: true, fixed: true, gravity: false, layer: 2, mask: 2 },
    ], 1, 0);
    assert.equal(filtered.hits.length, 0);
    assert.equal(filtered.bodies[0]?.x, 4);
    const trigger = stepWorld([
      { id: "mover", x: 0, y: 0, w: 10, h: 10, vx: 0, vy: 0, solid: true, fixed: false, gravity: false, layer: 1, mask: 1 },
      { id: "pad", x: 0, y: 0, w: 10, h: 10, vx: 0, vy: 0, solid: false, fixed: true, gravity: false, layer: 1, mask: 1 },
    ], 1, 0);
    assert.equal(trigger.hits[0]?.trigger, true);
    assert.equal(trigger.bodies[0]?.x, 0);
  });

  it("caps mixer voices, maps a gamepad snapshot, and plans a failed launch", () => {
    let bus = emptyMix();
    for (let i = 0; i < 4; i += 1) {
      const started = startVoice(bus, "sfx");
      assert.equal(started.accepted, true);
      bus = started.bus;
    }
    assert.equal(startVoice(bus, "sfx").accepted, false);
    assert.equal(audibleGain(setPaused(emptyMix(), true), "sfx", 0.2), 0);
    assert.equal(actionFromGamepad(
      { buttons: [false, true], axes: [0.9, 0] },
      { buttons: { 1: "east" }, axes: [{ index: 0, negative: "west", positive: "east", deadzone: 0.5 }] },
    ), "east");
    assert.equal(actionFromGamepad(
      { buttons: [false, false], axes: [-0.8, 0] },
      { buttons: { 0: "step" }, axes: [{ index: 0, negative: "west", positive: "east", deadzone: 0.5 }] },
    ), "west");
    const kept = afterLaunchFailure("seed failed", "throw", "skipped");
    assert.equal(kept.phase, "release-failed");
    assert.equal(kept.compositionOpen, true);
    assert.equal(kept.sessionHeld, true);
    const released = afterLaunchFailure("seed failed", "ok", "ok");
    assert.equal(released.phase, "refused");
    assert.equal(released.sessionHeld, false);
    const held = afterLaunchFailure("seed failed", "ok", "throw");
    assert.equal(held.sessionHeld, true);
    assert.equal(held.compositionOpen, false);
    assert.equal(stopAvailable({ runtimeActive: false, quiesced: true, sessionHeld: true }), true);
    assert.equal(stopAvailable({ runtimeActive: false, quiesced: false, sessionHeld: false }), false);
    assert.equal(stopAvailable({ runtimeActive: true, quiesced: false, sessionHeld: false }), true);
    assert.equal(stopAvailable({ runtimeActive: true, quiesced: true, sessionHeld: false }), false);
  });

  it("orders desktop shutdown without opening a window", () => {
    assert.equal(settingsError(defaultSettings()), undefined);
    assert.deepEqual(shutdownPlan({ session: true, composition: true, server: true }), [
      "release-session",
      "shutdown-composition",
      "close-server",
      "quit",
    ]);
    assert.equal(settingsError({ width: 100, height: 800, maximized: false, lastProject: "" }), "Window width is out of range.");
  });
});
