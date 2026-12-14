import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { callService, captureSave, restoreSave } from "../foundations/index.ts";
import { scriptedGuest, storeGuest, withCustomPadding } from "../foundations/wasm-build.ts";
import { registerStagedPackage } from "./local-store.ts";
import { createProjectLock } from "./project-lock.ts";
import { removeOwnedTree } from "./owned-tree.ts";
import { openLockedWasmBaseline, prepareLockedWasmReplacement } from "./locked-replacement.ts";

const target = "org.example.counter";
const other = "org.example.independent";
const slot = "example.counter";
const otherSlot = "example.independent";
function manifest(moduleId: string, version: string, fields: object) {
  return { moduleId, name: moduleId, version, moduleApi: "^1.0.0", ...fields };
}
function owner(moduleId: string, name: string) {
  return manifest(moduleId, "1.0.0", {
    exposesSlots: [{ slotId: name, contract: name, contractVersion: "1.0.0", kind: "service", required: true }],
  });
}
function provider(moduleId: string, version: string, name: string) {
  return manifest(moduleId, version, {
    save: { version: "1.0.0" }, connectsTo: [{ slot: name, contract: name + "/1" }],
  });
}
function registration(name: string): string {
  return JSON.stringify({ contributions: [{ slotId: name, id: "state", dispatch: true }] });
}
async function setup(root: string) {
  const store = join(root, "store");
  async function stage(m: ReturnType<typeof manifest>, bytes: Uint8Array) {
    const dir = join(root, m.moduleId + "-" + m.version);
    mkdirSync(dir);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
    writeFileSync(join(dir, "cgp-package.json"), JSON.stringify({
      formatVersion: 1, runtime: { kind: "wasm-core", entry: "module.wasm", abi: "cgp.abi/1" },
    }));
    writeFileSync(join(dir, "module.wasm"), bytes);
    await registerStagedPackage(dir, store);
  }
  await stage(owner("org.example.counter-owner", slot), scriptedGuest());
  await stage(owner("org.example.independent-owner", otherSlot), scriptedGuest());
  await stage(provider(target, "1.0.0", slot), storeGuest(registration(slot)));
  await stage(provider(target, "1.1.0", slot), withCustomPadding(storeGuest(registration(slot)), 4));
  await stage(provider(target, "1.2.0", slot), scriptedGuest({
    register: registration(slot), exportState: '{"count":0}', call: '{"count":0}',
  }));
  await stage(provider(other, "1.0.0", otherSlot), storeGuest(registration(otherSlot)));
  await stage(provider(other, "1.1.0", otherSlot), withCustomPadding(storeGuest(registration(otherSlot)), 4));
  function profile(version: string, otherVersion = "1.0.0") {
    return {
      profileId: "org.example.replacement-project", name: "Replacement project",
      modules: [
        { moduleId: "org.example.counter-owner", version: "1.0.0" },
        { moduleId: "org.example.independent-owner", version: "1.0.0" },
        { moduleId: target, version }, { moduleId: other, version: otherVersion },
      ],
    };
  }
  async function selection(version: string, otherVersion?: string) {
    const p = profile(version, otherVersion);
    return { profile: p, lock: await createProjectLock(store, p) };
  }
  return { store, selection };
}
async function read(current: Awaited<ReturnType<typeof openLockedWasmBaseline>>, name: string, count: number) {
  const reply = await callService(current.composition, name, null);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(reply.output, { count });
}

test("locked Wasm candidate preserves checkpoint, exact identities, baseline service and lease ownership", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-locked-replacement-"));
  try {
    const { store, selection } = await setup(root);
    const original = await selection("1.0.0");
    const next = await selection("1.1.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      const restored = await restoreSave(current.composition, {
        ...initial.document,
        slices: initial.document.slices.map(row => ({
          ...row, payload: { count: row.moduleId === target ? 7 : 19 },
        })),
      });
      assert.equal(restored.ok, true, JSON.stringify(restored));
      const checkpoint = await captureSave(current.composition);
      assert.equal(checkpoint.ok, true);
      const unrelated = await selection("1.1.0", "1.1.0");
      await assert.rejects(prepareLockedWasmReplacement(current, unrelated.profile, unrelated.lock, target), /unrelated/);
      const tampered = { ...next.lock, modules: next.lock.modules.map(row =>
        row.moduleId === target ? { ...row, artifactDigest: "sha256:" + "0".repeat(64) } : row) };
      await assert.rejects(prepareLockedWasmReplacement(current, next.profile, tampered, target), /identity differs/i);
      assert.equal(readdirSync(leases).length, 1);

      const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
      try {
        assert.equal(readdirSync(leases).length, 2);
        await assert.rejects(prepareLockedWasmReplacement(current, next.profile, next.lock, target), /available/);
        await read(current, slot, 7);
        await read(current, otherSlot, 19);
        const pending = candidate.rehearse(checkpoint);
        await read(current, otherSlot, 19);
        const report = await pending;
        assert.equal(report.result.status, "checkpoint-matched", JSON.stringify(report.result));
        assert.notEqual(report.currentModules.find(m => m.moduleId === target)?.artifactDigest,
          report.candidateModules.find(m => m.moduleId === target)?.artifactDigest);
        assert.deepEqual(report.candidateModules.map(m => m.packageTreeDigest), next.lock.modules.map(m => m.packageTreeDigest));
        assert.equal(report.candidateBefore.guests, 4);
        assert.equal(report.candidateBefore.memoryBytes, 4 * 65536);
        assert.equal(report.candidateAfter.guests, 0);
        assert.equal(report.candidateAfter.memoryBytes, 0);
        assert.equal(report.candidateAfter.binaryBytes, 0);
        assert.equal(report.candidateLeaseReleased, true);
        assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
        await read(current, slot, 7);
        await read(current, otherSlot, 19);
      } finally { await candidate.discard(); }

      const bad = await selection("1.2.0");
      const broken = await prepareLockedWasmReplacement(current, bad.profile, bad.lock, target);
      try {
        const report = await broken.rehearse(checkpoint);
        assert.equal(report.result.status, "discard-candidate", JSON.stringify(report.result));
        assert.equal(report.candidateAfter.guests, 0);
        assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
        await read(current, slot, 7);
      } finally { await broken.discard(); }

      const unused = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
      await unused.discard();
      await unused.discard();
      assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
    } finally { await current.shutdown(); }
    assert.equal(existsSync(leases), true);
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});
