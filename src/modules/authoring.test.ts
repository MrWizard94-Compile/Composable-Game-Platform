import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { callService } from "../foundations/dispatch.ts";
import { compose } from "../foundations/host.ts";
import { captureSave, restoreSave } from "../foundations/save.ts";
import { IN_PROCESS_POLICY } from "../foundations/backend.ts";
import { emptyMix, setPaused, startVoice, audibleGain } from "./audio-mix.ts";
import { actionFromGamepad } from "./input-map.ts";
import { afterLaunchFailure, stopAvailable } from "./launch-guard.ts";
import { stepWorld } from "./physics-aabb.ts";
import { packagesFor, CATALOG } from "./registry.ts";
import { PROFILES } from "./profiles.ts";
import { providerChoices } from "./provider-select.ts";
import { decodeWavPcm } from "./wav-pcm.ts";
import { editScene, historyOf, sceneError } from "./scene.ts";
import { takeFixedSteps } from "./schedule.ts";
import { validateProfile } from "../foundations/profile.ts";
import { defaultSettings, runShutdown, settingsError, shutdownPlan } from "../../apps/desktop/lifecycle.ts";
import { blankProfile, rememberProject, writeBlankProject } from "../../apps/desktop/projects.ts";
import { createConsoleServer } from "../../scripts/serve-console.ts";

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

  it("orders desktop shutdown without opening a window", async () => {
    assert.equal(settingsError(defaultSettings()), undefined);
    assert.deepEqual(shutdownPlan({ session: true, composition: true, server: true }), [
      "shutdown-composition",
      "release-session",
      "close-server",
      "quit",
    ]);
    assert.equal(settingsError({ width: 100, height: 800, maximized: false, lastProject: "" }), "Window width is out of range.");
    assert.equal(settingsError({ ...defaultSettings(), recents: ["ok", "x".repeat(513)] }), "Recent projects are invalid.");
    const order: string[] = [];
    assert.deepEqual(await runShutdown({ session: true, composition: true, server: true }, {
      shutdownComposition: () => { order.push("composition"); },
      releaseSession: () => { order.push("session"); },
      closeServer: () => { order.push("server"); },
      quit: () => { order.push("quit"); },
    }), ["shutdown-composition", "release-session", "close-server", "quit"]);
    assert.deepEqual(order, ["composition", "session", "server", "quit"]);
    const leaked: string[] = [];
    await assert.rejects(runShutdown({ session: true, composition: true, server: true }, {
      shutdownComposition: () => { throw new Error("composition still running"); },
      releaseSession: () => { leaked.push("session"); },
      closeServer: () => { leaked.push("server"); },
      quit: () => { leaked.push("quit"); },
    }));
    assert.deepEqual(leaked, []);
  });

  it("creates an empty project and can point the studio at another folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "cgp-project-"));
    mkdirSync(join(root, "one"));
    const first = writeBlankProject(join(root, "one"));
    const again = writeBlankProject(first.directory);
    assert.equal(again.created, false);
    const profile = blankProfile("Harbor");
    assert.equal(validateProfile(profile).ok, true);
    assert.equal(profile.modules.length, 0);
    assert.equal(profile.profileId, "local.harbor");
    assert.equal(JSON.stringify(profile).includes("scene-stage"), false);
    assert.deepEqual(rememberProject(["/tmp/old", first.directory], first.directory), [first.directory, "/tmp/old"]);
    const server = createConsoleServer({
      consoleRoot: root,
      storeDirectory: join(root, "store"),
      profilePath: first.profilePath,
      lockPath: first.lockPath,
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Studio server did not listen.");
    mkdirSync(join(root, "two"));
    const second = writeBlankProject(join(root, "two"));
    server.rebind({
      storeDirectory: join(root, "store"),
      profilePath: second.profilePath,
      lockPath: second.lockPath,
    });
    const response = await fetch("http://127.0.0.1:" + address.port + "/api/status");
    const status = await response.json() as { profilePath?: string };
    assert.equal(status.profilePath, second.profilePath);
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  it("discovers scene providers by capability and keeps their outcomes apart", async () => {
    const ignored = providerChoices(
      [{ id: "named", profile: { modules: [{ moduleId: "org.cgp.scene-stage", version: "1.0.0" }] } }],
      [{ moduleId: "org.cgp.scene-stage", name: "Name only", version: "1.0.0", provides: [] }],
      "cgp.scene",
      "^1.0.0",
    );
    assert.deepEqual(ignored, []);
    const discovered = providerChoices(
      [{ id: "board", profile: { modules: [{ moduleId: "org.example.board", version: "1.2.0" }] } }],
      [{ moduleId: "org.example.board", name: "Board", version: "1.2.0", provides: [{ capability: "cgp.scene", version: "1.2.0" }] }],
      "cgp.scene",
      "^1.0.0",
    );
    assert.equal(discovered[0]?.name, "Board");
    assert.equal(discovered[0]?.moduleId, "org.example.board");
    const manifests = CATALOG.map((entry) => {
      const row = entry.manifest as { moduleId?: string; name?: string; version?: string; provides?: { capability: string; version: string }[] };
      return { moduleId: row.moduleId ?? "", name: row.name ?? "", version: row.version ?? "", provides: row.provides ?? [] };
    });
    const choices = providerChoices(PROFILES, manifests, "cgp.scene", "^1.0.0");
    assert.equal(choices.length, 2);
    assert.equal(new Set(choices.map((item) => item.moduleId)).size, 2);
    let history = editScene(historyOf(), "add");
    history = editScene(history, "component", { component: "player" });
    history = editScene(history, "add");
    history = editScene(history, "component", { component: "objective" });
    history = editScene(history, "component-field", { component: "objective", field: "target", value: "object" });
    history = editScene(history, "component-field", { component: "objective", field: "kind", value: "touch" });
    history = editScene(history, "transform", { field: "x", value: 48 });
    history = editScene(history, "transform", { field: "y", value: 48 });
    const details: string[] = [];
    for (const choice of choices) {
      const profile = PROFILES.find((item) => item.id === choice.profileId);
      assert.ok(profile);
      const composition = await compose(packagesFor(profile.profile.modules.map((item) => item.moduleId)), { policy: IN_PROCESS_POLICY, profileName: choice.profileId });
      assert.equal((await callService(composition, "runtime.seed", { scene: history.current })).ok, true);
      assert.equal((await callService(composition, "runtime.act", { action: "step" })).ok, true);
      const status = await callService(composition, "runtime.status", {});
      details.push(String(status.ok ? (status.output as { detail?: string }).detail : ""));
      await composition.shutdown();
    }
    assert.equal(details.filter((item) => item.includes("Win")).length, 1);
    assert.equal(details.filter((item) => item.includes("Win")).length, 1);
    const locked = providerChoices(PROFILES, manifests, "cgp.scene", "^1.0.0", [{ moduleId: choices[0].moduleId, version: "1.0.0" }]);
    assert.equal(locked.length, 1);
    assert.equal(locked[0]?.moduleId, choices[0].moduleId);
  });

  it("decodes a 16-bit PCM wav into samples the mixer can play", () => {
    const samples = [0, 16384, -16384];
    const dataBytes = samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const write = (offset: number, text: string) => { for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index)); };
    write(0, "RIFF");
    view.setUint32(4, 36 + dataBytes, true);
    write(8, "WAVE");
    write(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true);
    view.setUint32(28, 16000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    write(36, "data");
    view.setUint32(40, dataBytes, true);
    samples.forEach((sample, index) => view.setInt16(44 + index * 2, sample, true));
    const decoded = decodeWavPcm(new Uint8Array(buffer));
    assert.equal(decoded.sampleRate, 8000);
    assert.equal(decoded.pcm.length, 3);
    assert.ok(Math.abs(decoded.pcm[1] - 0.5) < 0.01);
    assert.throws(() => decodeWavPcm(new Uint8Array(8)), /too small/);
  });
});
