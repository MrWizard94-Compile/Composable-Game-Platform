import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { backendOf, beginScopedMaintenance, callService, captureSave, captureScopedCheckpoint, restoreSave, sessionOf } from "../foundations/index.ts";
import { retireScopedModule } from "../foundations/host.ts";
import type { WasmBackend } from "../foundations/wasm-backend.ts";
import { abiExports, abiSupportFuncs, compileWasm, scriptedGuest, storeGuest, wasmOp, withCustomPadding } from "../foundations/wasm-build.ts";
import { registerStagedPackage } from "./local-store.ts";
import { createProjectLock } from "./project-lock.ts";
import { removeOwnedTree } from "./owned-tree.ts";
import { openLockedWasmBaseline, prepareLockedWasmReplacement, verifyCutoverRecovery } from "./locked-replacement.ts";

const target = "org.example.counter";
const other = "org.example.independent";
const slot = "example.counter";
const otherSlot = "example.independent";
function manifest(moduleId: string, version: string, fields: object) {
  return { moduleId, name: moduleId, version, moduleApi: "^1.0.0", ...fields };
}
function owner(moduleId: string, name: string, readOnly = false) {
  return manifest(moduleId, "1.0.0", {
    exposesSlots: [{ slotId: name, contract: name, contractVersion: "1.0.0", kind: "service", required: true, ...(readOnly ? { mutates: false } : {}) }],
  });
}
function provider(moduleId: string, version: string, name: string, saveVersion = "1.0.0") {
  return manifest(moduleId, version, {
    save: { version: saveVersion }, connectsTo: [{ slot: name, contract: name + "/1" }],
  });
}
function registration(name: string): string {
  return JSON.stringify({ contributions: [{ slotId: name, id: "state", dispatch: true }] });
}
// A real guest that starts at zero but silently corrupts every imported count.
// No host-side mock or exception: the independent checkpoint must catch the fault.
function corruptingImportGuest(): Uint8Array {
  const op = wasmOp;
  const register = new TextEncoder().encode(registration(slot));
  const state = new TextEncoder().encode('{"count":0}');
  const registerAt = 400;
  const stateAt = Math.max(512, registerAt + register.length);
  return compileWasm({
    types: [{ params: 3, results: 1 }, { params: 1, results: 1 }, { params: 0, results: 1 }],
    funcs: [...abiSupportFuncs(), { type: 0, body: [
      ...op.localGet(0), ...op.i32Eqz, ...op.if,
      ...op.i32Const(registerAt), ...op.globalSet(1),
      ...op.i32Const(register.length), ...op.globalSet(2),
      ...op.i32Const(0), ...op.ret, ...op.end,
      ...op.localGet(0), ...op.i32Const(4), ...op.i32Eq, ...op.if,
      ...op.i32Const(stateAt + 9), ...op.i32Const(57), ...op.i32Store8,
      ...op.end,
      ...op.i32Const(stateAt), ...op.globalSet(1),
      ...op.i32Const(state.length), ...op.globalSet(2), ...op.i32Const(0),
    ] }],
    memory: { min: 1, max: 1 },
    globals: [{ init: 1024 }, { init: stateAt }, { init: state.length }],
    exports: abiExports(0),
    data: [{ offset: registerAt, bytes: register }, { offset: stateAt, bytes: state }],
  });
}

async function setup(root: string, readOnly = false, includeImportFault = false) {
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
  await stage(owner("org.example.counter-owner", slot, readOnly), scriptedGuest());
  await stage(owner("org.example.independent-owner", otherSlot), scriptedGuest());
  await stage(provider(target, "1.0.0", slot), storeGuest(registration(slot)));
  if (includeImportFault) {
    await stage(provider(target, "1.0.1", slot), corruptingImportGuest());
    await stage(provider(target, "1.0.2", slot), scriptedGuest({ register: registration(slot), exportState: '{"count":0}', call: '{"count":0}', shutdownFault: true }));
  }
  await stage(provider(target, "1.1.0", slot), withCustomPadding(storeGuest(registration(slot)), 4));
  await stage(provider(target, "1.2.0", slot), scriptedGuest({
    register: registration(slot), exportState: '{"count":0}', call: '{"count":0}',
  }));
  // Same state behavior but wrong service output: R2 alone cannot reject this.
  await stage(provider(target, "1.3.0", slot), storeGuest(registration(slot), true));
  await stage(provider(target, "1.4.0", slot), storeGuest(registration(slot), false, true));
  if (includeImportFault) await stage(provider(target, "1.5.0", slot), storeGuest(registration(slot), false, true, true));
  await stage(provider(target, "2.0.0", slot, "2.0.0"), storeGuest(registration(slot)));
  await stage(provider(target, "2.1.0", slot, "2.0.0"), scriptedGuest({
    register: registration(slot), exportState: '{"total":0}', call: '{"total":0}',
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

test("independent oracle compares private exact-lock replicas and catches checkpoint-compatible behavioral regression", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-replacement-trial-"));
  try {
    const { store, selection } = await setup(root);
    const original = await selection("1.0.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      const restored = await restoreSave(current.composition, {
        ...initial.document,
        slices: initial.document.slices.map(row => ({ ...row, payload: { count: row.moduleId === target ? 7 : 19 } })),
      });
      assert.equal(restored.ok, true);
      const checkpoint = await captureSave(current.composition);
      const plan = {
        cases: [
          { slotId: slot, input: null, expected: { count: 7 } },
          { slotId: otherSlot, input: { probe: 1 }, expected: { count: 19 } },
          { slotId: slot, input: { probe: 2 }, expected: { count: 7 } },
          { slotId: otherSlot, input: null, expected: { count: 19 } },
        ],
        // Independent oracle, not learned from either guest's reported outputs.
        expectedFinalSlices: [
          { moduleId: target, version: "1.0.0", payload: { count: 7 } },
          { moduleId: other, version: "1.0.0", payload: { count: 19 } },
        ],
      };
      for (const [version, expected] of [
        ["1.1.0", "matched"], ["1.3.0", "candidate-mismatch"], ["1.1.0", "baseline-invalid"],
      ] as const) {
        const next = await selection(version);
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const input = expected === "baseline-invalid"
            ? { ...plan, cases: plan.cases.map(row => ({ ...row, expected: { count: -1 } })) } : plan;
          const report = await candidate.compare(checkpoint, input);
          assert.equal(report.result.status, "checkpoint-matched", JSON.stringify(report.result));
          assert.equal(report.trial?.status, expected, JSON.stringify(report.trial));
          assert.equal(report.trial?.samples.length, 4);
          assert.equal(report.trial?.baselineFinalMatches, true);
          assert.equal(report.trial?.candidateFinalMatches, true);
          assert.match(report.trial!.planDigest, /^sha256:[0-9a-f]{64}$/);
          assert.ok(report.trial!.samples.every(row => Number.isFinite(row.baseline.elapsedMs) &&
            row.baseline.elapsedMs >= 0 && Number.isFinite(row.candidate.elapsedMs) && row.candidate.elapsedMs >= 0));
          if (expected === "candidate-mismatch") {
            assert.equal(report.trial!.samples.filter(row => row.baseline.ok && !row.candidate.ok).length, 2);
          }
          assert.equal(report.replicaAfter?.guests, 0);
          assert.equal(report.replicaAfter?.memoryBytes, 0);
          assert.equal(report.replicaAfter?.binaryBytes, 0);
          assert.equal(report.candidateAfter.guests, 0);
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          assert.deepEqual(await captureSave(current.composition), checkpoint);
          await read(current, slot, 7);
          await read(current, otherSlot, 19);
        } finally { await candidate.discard(); }
      }
      const next = await selection("1.1.0");
      const refused = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
      try {
        assert.throws(() => refused.compare(checkpoint, { ...plan, cases: [] }), /1–32/);
        const report = await refused.compare(checkpoint, {
          ...plan, cases: plan.cases.filter(row => row.slotId === otherSlot),
        });
        assert.equal(report.trial?.status, "refused");
        assert.equal(report.trial?.samples.length, 0);
        assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
      } finally { await refused.discard(); }
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("explicit version migration preserves all values and refuses invalid plans and lossy candidate", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-version-migration-"));
  try {
    const { store, selection } = await setup(root);
    const original = await selection("1.0.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      const restored = await restoreSave(current.composition, {
        ...initial.document,
        slices: initial.document.slices.map(row => ({
          ...row, payload: row.moduleId === target ? { count: 7, metadata: { tag: "kept" } } : { count: 19 },
        })),
      });
      assert.equal(restored.ok, true, JSON.stringify(restored));
      const checkpoint = await captureSave(current.composition);
      assert.equal(checkpoint.ok, true);
      const plan = {
        fromSchema: "1.0.0", toSchema: "2.0.0",
        renames: [{ from: "count", to: "total" }],
        expectedPayload: { total: 7, metadata: { tag: "kept" } },
      };
      const next = await selection("2.0.0");
      const bad = await selection("2.1.0");
      const trials = [
        { next, plan, status: "migration-matched" },
        { next, plan: { ...plan, fromSchema: "0.9.0" }, status: "refused" },
        { next, plan: { ...plan, toSchema: "3.0.0" }, status: "refused" },
        { next, plan: { ...plan, renames: [{ from: "count", to: "metadata" }] }, status: "refused" },
        { next, plan: { ...plan, renames: [{ from: "missing", to: "total" }] }, status: "refused" },
        { next, plan: { ...plan, expectedPayload: { total: 7 } }, status: "refused" },
        { next, plan: { ...plan, renames: [{ from: "count", to: "__proto__" }] }, status: "refused" },
        { next: bad, plan, status: "discard-candidate" },
      ];
      const strict = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
      try { assert.equal((await strict.rehearse(checkpoint)).result.status, "refused"); }
      finally { await strict.discard(); }
      for (const row of trials) {
        const candidate = await prepareLockedWasmReplacement(current, row.next.profile, row.next.lock, target);
        try {
          const report = await candidate.migrate(checkpoint, row.plan);
          assert.equal(report.result.status, row.status, JSON.stringify(report.result));
          if (report.result.status === "migration-matched") {
            assert.deepEqual(report.result.migration, { fromSchema: "1.0.0", toSchema: "2.0.0", renamedFields: 1 });
            assert.deepEqual(report.result.restored, [target, other].sort());
          }
          assert.equal(report.trial, undefined);
          assert.equal(report.candidateAfter.guests, 0);
          assert.equal(report.candidateAfter.memoryBytes, 0);
          assert.equal(report.candidateAfter.binaryBytes, 0);
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          assert.deepEqual(await captureSave(current.composition), checkpoint);
          await read(current, otherSlot, 19);
        } finally { await candidate.discard(); }
      }
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("exact locked Wasm activation captures only affected state under a held maintenance fence", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-scoped-checkpoint-"));
  try {
    const { store, selection } = await setup(root);
    const original = await selection("1.0.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      const restored = await restoreSave(current.composition, {
        ...initial.document, slices: initial.document.slices.map(row => ({
          ...row, payload: { count: row.moduleId === target ? 7 : 19 },
        })),
      });
      assert.equal(restored.ok, true);
      const before = await captureSave(current.composition);
      assert.equal(before.ok, true);
      const fence = beginScopedMaintenance(current.composition, [target]);
      try {
        assert.deepEqual(await fence.drain(0), { status: "drained", pending: 0 });
        const scoped = await captureScopedCheckpoint(current.composition, fence);
        assert.equal(scoped.status, "captured", JSON.stringify(scoped));
        if (scoped.status !== "captured") assert.fail("scope not captured");
        assert.deepEqual(scoped.checkpoint.slices, [{ moduleId: target, version: "1.0.0", payload: { count: 7 } }]);
        assert.deepEqual(scoped.checkpoint.modules, [target, "org.example.counter-owner"].sort());
        assert.equal((await callService(current.composition, slot, null)).ok, false);
        await read(current, otherSlot, 19);
        assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
      } finally { fence.resume(); }
      assert.deepEqual(await captureSave(current.composition), before);
      await read(current, slot, 7);
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("fresh scoped transfer rehearses exact candidate state, refuses wrong or stale fences and drops lossy candidates", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-scoped-transfer-"));
  try {
    const { store, selection } = await setup(root);
    const original = await selection("1.0.0");
    const next = await selection("1.1.0");
    const bad = await selection("1.2.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      const restored = await restoreSave(current.composition, {
        ...initial.document, slices: initial.document.slices.map(row => ({
          ...row, payload: { count: row.moduleId === target ? 7 : 19 },
        })),
      });
      assert.equal(restored.ok, true);
      const before = await captureSave(current.composition);
      const wrong = beginScopedMaintenance(current.composition, [other]);
      try {
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          assert.equal((await candidate.rehearseScoped(wrong)).result.status, "refused");
        } finally { await candidate.discard(); }
      } finally { wrong.resume(); }
      const fence = beginScopedMaintenance(current.composition, [target]);
      try {
        for (const variant of [
          { selection: next, handle: { ...fence }, status: "refused" },
          { selection: next, handle: fence, status: "scoped-transfer-matched" },
          { selection: bad, handle: fence, status: "discard-candidate" },
        ]) {
          const candidate = await prepareLockedWasmReplacement(current, variant.selection.profile, variant.selection.lock, target);
          try {
            const pending = candidate.rehearseScoped(variant.handle);
            await read(current, otherSlot, 19);
            const report = await pending;
            assert.equal(report.result.status, variant.status, JSON.stringify(report.result));
            if (report.result.status === "scoped-transfer-matched") {
              assert.deepEqual(report.result.restored, [target]);
              assert.deepEqual(report.result.scope, [target, "org.example.counter-owner"].sort());
              assert.deepEqual(report.result.notices.map(row => [row.code, row.moduleId]), [["save.absent", other]]);
            }
            assert.equal(report.candidateAfter.guests, 0);
            assert.equal(report.candidateAfter.memoryBytes, 0);
            assert.equal(report.candidateAfter.binaryBytes, 0);
            assert.equal(report.candidateLeaseReleased, true);
            assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
            assert.equal((await callService(current.composition, slot, null)).ok, false);
            assert.deepEqual(await fence.drain(0), { status: "drained", pending: 0 });
          } finally { await candidate.discard(); }
        }
      } finally { fence.resume(); }
      const stale = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
      try { assert.equal((await stale.rehearseScoped(fence)).result.status, "refused"); }
      finally { await stale.discard(); }
      assert.deepEqual(await captureSave(current.composition), before);
      await read(current, slot, 7);
      await read(current, otherSlot, 19);
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("bounded read-only service handoff pins source through retirement and refuses wrong routes, output and state changes", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-service-handoff-"));
  try {
    const { store, selection } = await setup(root, true);
    const original = await selection("1.0.0");
    const next = await selection("1.1.0");
    const echo = await selection("1.3.0");
    const mutating = await selection("1.4.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      assert.equal((await restoreSave(current.composition, {
        ...initial.document, slices: initial.document.slices.map(row => ({
          ...row, payload: { count: row.moduleId === target ? 7 : 19 },
        })),
      })).ok, true);
      const before = await captureSave(current.composition);
      const fence = beginScopedMaintenance(current.composition, [target]);
      try {
        const good = { slotId: slot, cases: [{ input: null, expected: { count: 7 } }, { input: { request: 2 }, expected: { count: 7 } }] };
        const cases = [
          { selection: next, plan: { ...good, slotId: otherSlot }, status: "refused", reason: "replacement.handoff-route" },
          { selection: next, plan: good, status: "service-handoff-matched" },
          { selection: echo, plan: good, status: "discard-candidate", reason: "replacement.handoff-output" },
          // Output agrees with the oracle, but the declared state has changed.
          { selection: mutating, plan: { slotId: slot, cases: [{ input: null, expected: { count: 8 } }] }, status: "discard-candidate", reason: "replacement.handoff-state" },
        ];
        for (const row of cases) {
          const candidate = await prepareLockedWasmReplacement(current, row.selection.profile, row.selection.lock, target);
          try {
            assert.throws(() => candidate.rehearseServiceHandoff(fence, { slotId: slot, cases: [] }), /1–16/);
            const pending = candidate.rehearseServiceHandoff(fence, row.plan);
            assert.equal(fence.resume(), false);
            assert.equal((await captureScopedCheckpoint(current.composition, fence)).status, "refused");
            assert.equal((await callService(current.composition, slot, null)).ok, false);
            await read(current, otherSlot, 19);
            const report = await pending;
            assert.equal(report.result.status, row.status, JSON.stringify(report.result));
            if (report.result.status === "service-handoff-matched") {
              assert.equal(report.result.calls, 2);
              assert.equal(report.result.slotId, slot);
              assert.deepEqual(report.result.restored, [target]);
            } else if ("reasons" in report.result) assert.deepEqual(report.result.reasons, [row.reason]);
            assert.equal(report.candidateAfter.guests, 0);
            assert.equal(report.candidateAfter.memoryBytes, 0);
            assert.equal(report.candidateAfter.binaryBytes, 0);
            assert.equal(report.candidateLeaseReleased, true);
            assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
            assert.equal((await callService(current.composition, slot, null)).ok, false);
            assert.deepEqual(await fence.drain(0), { status: "drained", pending: 0 });
          } finally { await candidate.discard(); }
        }
      } finally { assert.equal(fence.resume(), true); }
      assert.deepEqual(await captureSave(current.composition), before);
      await read(current, slot, 7);
      await read(current, otherSlot, 19);
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("retained read-only lease preserves exclusive route ownership across separate calls and verifies release", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-retained-service-"));
  try {
    const { store, selection } = await setup(root, true);
    const original = await selection("1.0.0");
    const next = await selection("1.1.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      assert.equal((await restoreSave(current.composition, {
        ...initial.document, slices: initial.document.slices.map(row => ({
          ...row, payload: { count: row.moduleId === target ? 7 : 19 },
        })),
      })).ok, true);
      const before = await captureSave(current.composition);
      const qualification = { slotId: slot, cases: [{ input: null, expected: { count: 7 } }] };
      const fence = beginScopedMaintenance(current.composition, [target]);
      try {
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const workload = { slotId: slot, cases: [
            { input: { request: 1 }, expected: { count: 7 } },
            { input: { request: 2 }, expected: { count: 7 } },
          ] };
          assert.throws(() => candidate.retainServiceHandoff(fence, qualification, { ...workload, slotId: otherSlot }), /qualified slot/);
          const opening = candidate.retainServiceHandoff(fence, qualification, workload);
          workload.cases[0]!.expected.count = -1;
          assert.equal(fence.resume(), false);
          const opened = await opening;
          assert.equal(opened.status, "retained", JSON.stringify(opened));
          if (opened.status !== "retained") assert.fail("lease not retained");
          const lease = opened.lease;
          assert.equal(lease.totalRequests, 2);
          assert.equal(readdirSync(leases).length, 2);
          await assert.rejects(prepareLockedWasmReplacement(current, next.profile, next.lock, target), /available/);
          assert.equal((await callService(current.composition, slot, null)).ok, false);
          const first = lease.next();
          assert.deepEqual(await lease.next(), { status: "refused", reason: "busy" });
          assert.deepEqual(await first, { status: "delivered", index: 0, output: { count: 7 } });
          await read(current, otherSlot, 19);
          assert.equal(fence.resume(), false);
          assert.deepEqual(await lease.next(), { status: "delivered", index: 1, output: { count: 7 } });
          assert.deepEqual(await lease.next(), { status: "refused", reason: "exhausted" });
          const retired = await lease.release();
          assert.equal(retired.candidateAfter.guests, 0);
          assert.equal(retired.candidateAfter.memoryBytes, 0);
          assert.equal(retired.candidateAfter.binaryBytes, 0);
          assert.equal(retired.candidateLeaseReleased, true);
          assert.deepEqual(await lease.release(), retired);
          assert.deepEqual(await lease.next(), { status: "refused", reason: "closed" });
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
        } finally { await candidate.discard(); }

        // Independent oracle failure retires and denies further requests; no
        // original execution or automatic fallback is permitted.
        const bad = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const opened = await bad.retainServiceHandoff(fence, qualification, {
            slotId: slot, cases: [{ input: null, expected: { count: -1 } }],
          });
          if (opened.status !== "retained") assert.fail(JSON.stringify(opened));
          assert.deepEqual(await opened.lease.next(), {
            status: "failed", reason: "replacement.handoff-output", candidateLeaseReleased: true,
          });
          assert.deepEqual(await opened.lease.next(), { status: "refused", reason: "closed" });
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          assert.equal((await callService(current.composition, slot, null)).ok, false);
        } finally { await bad.discard(); }

        // Explicit release while a request is admitted stops new admission,
        // then waits for that exact request to settle before retirement.
        const racing = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const opened = await racing.retainServiceHandoff(fence, qualification, qualification);
          if (opened.status !== "retained") assert.fail(JSON.stringify(opened));
          const admitted = opened.lease.next();
          const retiring = opened.lease.release();
          assert.deepEqual(await opened.lease.next(), { status: "refused", reason: "closed" });
          assert.equal(fence.resume(), false);
          assert.equal((await admitted).status, "delivered");
          assert.equal((await retiring).candidateAfter.guests, 0);
        } finally { await racing.discard(); }
      } finally { assert.equal(fence.resume(), true); }
      assert.deepEqual(await captureSave(current.composition), before);
      await read(current, slot, 7);
      await read(current, otherSlot, 19);
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("stateful scoped trial verifies each target transition and retires without source commit", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-stateful-handoff-"));
  try {
    const { store, selection } = await setup(root);
    const original = await selection("1.0.0");
    const mutating = await selection("1.4.0");
    const unchanged = await selection("1.1.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      assert.equal((await restoreSave(current.composition, {
        ...initial.document, slices: initial.document.slices.map(row => ({
          ...row, payload: { count: row.moduleId === target ? 7 : 19 },
        })),
      })).ok, true);
      const before = await captureSave(current.composition);
      const fence = beginScopedMaintenance(current.composition, [target]);
      try {
        const oracle = () => ({ slotId: slot, cases: [
          { input: null, expected: { count: 8 }, expectedTargetPayload: { count: 8 } },
          { input: { request: 2 }, expected: { count: 9 }, expectedTargetPayload: { count: 9 } },
        ] });
        const cases = [
          { selection: mutating, plan: oracle(), status: "stateful-handoff-matched", reason: undefined },
          { selection: mutating, plan: { ...oracle(), slotId: otherSlot }, status: "refused", reason: "replacement.stateful-route" },
          { selection: unchanged, plan: oracle(), status: "discard-candidate", reason: "replacement.stateful-output" },
          { selection: mutating, plan: { slotId: slot, cases: [{ input: null, expected: { count: 8 }, expectedTargetPayload: { count: 9 } }] },
            status: "discard-candidate", reason: "replacement.stateful-state" },
          { selection: mutating, plan: { slotId: slot, cases: [{ input: null, expected: { count: 8 }, expectedTargetPayload: { count: 7 } }] },
            status: "discard-candidate", reason: "replacement.stateful-no-change" },
        ];
        for (const row of cases) {
          const candidate = await prepareLockedWasmReplacement(current, row.selection.profile, row.selection.lock, target);
          try {
            assert.throws(() => candidate.rehearseStatefulHandoff(fence, { slotId: slot, cases: [] }), /1–16/);
            assert.throws(() => candidate.rehearseStatefulHandoff(fence, { slotId: slot, cases: [{ input: null, expected: { count: 8 } }] }), /output\/state/);
            const pending = candidate.rehearseStatefulHandoff(fence, row.plan);
            if (row.status === "stateful-handoff-matched") row.plan.cases[0]!.expectedTargetPayload.count = -1;
            assert.equal(fence.resume(), false);
            assert.equal((await callService(current.composition, slot, null)).ok, false);
            await read(current, otherSlot, 19);
            const report = await pending;
            assert.equal(report.result.status, row.status, JSON.stringify(report.result));
            if (report.result.status === "stateful-handoff-matched") {
              assert.equal(report.result.calls, 2);
              assert.deepEqual(report.result.finalTarget, { moduleId: target, version: "1.0.0", payload: { count: 9 } });
              assert.deepEqual(report.result.restored, [target]);
            } else if ("reasons" in report.result) assert.deepEqual(report.result.reasons, [row.reason]);
            assert.equal(report.candidateLeaseReleased, true);
            assert.equal(report.candidateAfter.guests, 0);
            assert.equal(report.candidateAfter.memoryBytes, 0);
            assert.equal(report.candidateAfter.binaryBytes, 0);
            assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
            assert.equal((await callService(current.composition, slot, null)).ok, false);
            assert.deepEqual(await fence.drain(0), { status: "drained", pending: 0 });
          } finally { await candidate.discard(); }
        }
      } finally { assert.equal(fence.resume(), true); }
      assert.deepEqual(await captureSave(current.composition), before);
      await read(current, slot, 7);
      await read(current, otherSlot, 19);
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("explicit stateful handoff commits only the verified target after candidate retirement", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-scoped-commit-"));
  try {
    const { store, selection } = await setup(root);
    const original = await selection("1.0.0");
    const next = await selection("1.4.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      assert.equal((await restoreSave(current.composition, {
        ...initial.document, slices: initial.document.slices.map(row => ({
          ...row, payload: { count: row.moduleId === target ? 7 : 19 },
        })),
      })).ok, true);
      const fence = beginScopedMaintenance(current.composition, [target]);
      try {
        const before = await captureScopedCheckpoint(current.composition, fence);
        if (before.status !== "captured") assert.fail(JSON.stringify(before));
        const plan = { slotId: slot, cases: [{ input: null, expected: { count: 8 }, expectedTargetPayload: { count: 8 } }] };
        const stale = { ...before.checkpoint, slices: before.checkpoint.slices.map(row => ({ ...row, payload: { count: 6 } })) };
        const rejected = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const report = await rejected.commitStatefulHandoff(fence, plan, stale);
          assert.equal(report.result.status, "refused");
          assert.equal(report.commit, null);
          assert.deepEqual(await captureScopedCheckpoint(current.composition, fence), before);
        } finally { await rejected.discard(); }
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const pending = candidate.commitStatefulHandoff(fence, plan, before.checkpoint);
          assert.equal(fence.resume(), false);
          plan.cases[0]!.expectedTargetPayload.count = -1;
          await read(current, otherSlot, 19);
          const report = await pending;
          assert.equal(report.result.status, "stateful-handoff-matched", JSON.stringify(report));
          assert.equal(report.commit?.status, "committed", JSON.stringify(report));
          assert.equal(report.candidateLeaseReleased, true);
          assert.equal(report.candidateAfter.guests, 0);
          assert.equal(report.candidateAfter.memoryBytes, 0);
          assert.equal(report.candidateAfter.binaryBytes, 0);
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          const after = await captureScopedCheckpoint(current.composition, fence);
          assert.equal(after.status, "captured");
          if (after.status !== "captured") assert.fail(JSON.stringify(after));
          assert.deepEqual(after.checkpoint.slices, [{ moduleId: target, version: "1.0.0", payload: { count: 8 } }]);
          assert.equal((await callService(current.composition, slot, null)).ok, false);
        } finally { await candidate.discard(); }
      } finally { assert.equal(fence.resume(), true); }
      await read(current, slot, 8);
      await read(current, otherSlot, 19);
      assert.equal(current.modules.find(row => row.moduleId === target)?.version, "1.0.0");
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("real Wasm source import faults distinguish verified rollback from unresolved recovery", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-scoped-native-recovery-"));
  try {
    const { store, selection } = await setup(root, false, true);
    const next = await selection("1.4.0");
    const leases = join(store, ".cgp-store.composition-leases");
    // 1.2.0 silently ignores imports; 1.0.1 silently corrupts them.
    for (const [version, outcome] of [
      ["1.2.0", "rolled-back"], ["1.0.1", "unresolved"],
    ] as const) {
      const original = await selection(version);
      const current = await openLockedWasmBaseline(store, original.profile, original.lock);
      try {
        const initial = await captureSave(current.composition);
        assert.equal(initial.ok, true);
        // Seed only the independent guest; do not invoke the target's faulty import.
        assert.equal((await restoreSave(current.composition, {
          ...initial.document, slices: initial.document.slices.filter(row => row.moduleId === other)
            .map(row => ({ ...row, payload: { count: 19 } })),
        })).ok, true);
        await read(current, slot, 0);
        await read(current, otherSlot, 19);
        const fence = beginScopedMaintenance(current.composition, [target]);
        const before = await captureScopedCheckpoint(current.composition, fence);
        if (before.status !== "captured") assert.fail(JSON.stringify(before));
        assert.deepEqual(before.checkpoint.slices, [{ moduleId: target, version: "1.0.0", payload: { count: 0 } }]);
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const report = await candidate.commitStatefulHandoff(fence, {
            slotId: slot, cases: [{ input: null, expected: { count: 1 }, expectedTargetPayload: { count: 1 } }],
          }, before.checkpoint);
          assert.equal(report.result.status, "stateful-handoff-matched", JSON.stringify(report));
          assert.equal(report.commit?.status, outcome, JSON.stringify(report));
          assert.equal(report.candidateLeaseReleased, true);
          assert.equal(report.candidateAfter.guests, 0);
          assert.equal(report.candidateAfter.memoryBytes, 0);
          assert.equal(report.candidateAfter.binaryBytes, 0);
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          assert.equal((await callService(current.composition, slot, null)).ok, false);
          await read(current, otherSlot, 19);
          if (outcome === "rolled-back") {
            assert.deepEqual(report.commit, { status: "rolled-back", checkpoint: before.checkpoint, reason: "commit.write-unverified" });
            assert.deepEqual(await captureScopedCheckpoint(current.composition, fence), before);
            assert.equal(fence.resume(), true);
            await read(current, slot, 0);
          } else {
            assert.deepEqual(report.commit, { status: "unresolved", reason: "commit.recovery-unverified" });
            assert.equal(fence.resume(), false);
            assert.equal((await fence.drain(0)).status, "inactive");
            assert.equal((await captureScopedCheckpoint(current.composition, fence)).status, "refused");
            assert.equal((await callService(current.composition, slot, null)).ok, false);
            await read(current, otherSlot, 19);
          }
        } finally { await candidate.discard(); }
        assert.equal(current.modules.find(row => row.moduleId === target)?.version, version);
      } finally { await current.shutdown(); }
      assert.deepEqual(readdirSync(leases), []);
    }
  } finally { removeOwnedTree(root); }
});

test("qualified read-only executable route handles public dispatch without original fallback", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-routed-service-"));
  try {
    const { store, selection } = await setup(root, true);
    const original = await selection("1.0.0");
    const next = await selection("1.1.0");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const leases = join(store, ".cgp-store.composition-leases");
    try {
      const initial = await captureSave(current.composition);
      assert.equal((await restoreSave(current.composition, {
        ...initial.document, slices: initial.document.slices.map(row => ({
          ...row, payload: { count: row.moduleId === target ? 7 : 19 },
        })),
      })).ok, true);
      const before = await captureSave(current.composition);
      const fence = beginScopedMaintenance(current.composition, [target]);
      try {
        const qualification = { slotId: slot, cases: [{ input: null, expected: { count: 7 } }] };
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const workload = { slotId: slot, cases: [
            { input: { request: 1 }, expected: { count: 7 } },
            { input: { request: 2 }, expected: { count: 7 } },
          ] };
          const opening = candidate.routeServiceHandoff(fence, qualification, workload);
          assert.equal((await callService(current.composition, slot, null)).ok, false);
          workload.cases[0]!.expected.count = -1;
          const opened = await opening;
          if (opened.status !== "routed") assert.fail(JSON.stringify(opened));
          assert.equal(Object.hasOwn(opened.lease, "next"), false);
          assert.equal(fence.resume(), false);
          assert.equal((await callService(current.composition, slot, { request: 0 })).reason, "replacement.route-input");
          assert.equal((await fence.drain(0)).status, "inactive");
          const reentrant: ReturnType<typeof callService>[] = [];
          const invalid = { get request() {
            reentrant.push(callService(current.composition, slot, { request: 1 }));
            return 0;
          } };
          assert.equal((await callService(current.composition, slot, invalid)).reason, "replacement.route-input");
          assert.ok(reentrant.length > 0);
          for (const nested of reentrant) assert.equal((await nested).reason, "replacement.route-busy");
          const pending = callService(current.composition, slot, { request: 1 });
          assert.equal((await callService(current.composition, slot, { request: 2 })).reason, "replacement.route-busy");
          const first = await pending;
          assert.equal(first.ok, true, JSON.stringify(first));
          assert.deepEqual(first.output, { count: 7 });
          assert.deepEqual(first.routedRelease, { version: "1.1.0",
            artifactDigest: next.lock.modules.find(row => row.moduleId === target)?.artifactDigest });
          assert.equal(first.moduleId, target);
          const independent = await callService(current.composition, otherSlot, null);
          assert.deepEqual(independent.output, { count: 19 });
          assert.equal(independent.routedRelease, undefined);
          const second = callService(current.composition, slot, { request: 2 });
          const releasing = opened.lease.release();
          assert.equal((await callService(current.composition, slot, { request: 2 })).ok, false);
          assert.equal(fence.resume(), false);
          assert.equal((await second).ok, true);
          const retired = await releasing;
          assert.equal(retired.candidateAfter.guests, 0);
          assert.equal(retired.candidateAfter.memoryBytes, 0);
          assert.equal(retired.candidateAfter.binaryBytes, 0);
          assert.equal(retired.candidateLeaseReleased, true);
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          assert.equal((await callService(current.composition, slot, null)).ok, false);
        } finally { await candidate.discard(); }
        const bad = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const opened = await bad.routeServiceHandoff(fence, qualification, {
            slotId: slot, cases: [{ input: null, expected: { count: -1 } }],
          });
          if (opened.status !== "routed") assert.fail(JSON.stringify(opened));
          assert.equal((await callService(current.composition, slot, null)).reason, "replacement.handoff-output");
          assert.equal((await callService(current.composition, slot, null)).ok, false);
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          await read(current, otherSlot, 19);
        } finally { await bad.discard(); }
      } finally { assert.equal(fence.resume(), true); }
      assert.deepEqual(await captureSave(current.composition), before);
      const resumed = await callService(current.composition, slot, null);
      assert.deepEqual(resumed.output, { count: 7 });
      assert.equal(resumed.routedRelease, undefined);
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("one-request public stateful route acknowledges only a verified source commit", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-routed-stateful-"));
  try {
    const { store, selection } = await setup(root, false, true);
    const next = await selection("1.4.0");
    const leases = join(store, ".cgp-store.composition-leases");
    for (const [version, expectedCommit] of [
      ["1.0.0", "committed"], ["1.2.0", "rolled-back"], ["1.0.1", "unresolved"],
    ] as const) {
      const original = await selection(version);
      const current = await openLockedWasmBaseline(store, original.profile, original.lock);
      try {
        const initial = await captureSave(current.composition);
        assert.equal((await restoreSave(current.composition, {
          ...initial.document, slices: initial.document.slices.filter(row => row.moduleId === other)
            .map(row => ({ ...row, payload: { count: 19 } })),
        })).ok, true);
        await read(current, slot, 0);
        const fence = beginScopedMaintenance(current.composition, [target]);
        const before = await captureScopedCheckpoint(current.composition, fence);
        if (before.status !== "captured") assert.fail(JSON.stringify(before));
        const plan = () => ({ slotId: slot, cases: [{ input: { request: 1 },
          expected: { count: 1 }, expectedTargetPayload: { count: 1 } }] });
        if (expectedCommit === "committed") {
          const stale = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
          try {
            const wrong = { ...before.checkpoint, slices: before.checkpoint.slices.map(row => ({ ...row, payload: { count: 2 } })) };
            const refused = await stale.routeStatefulCommit(fence, plan(), wrong);
            assert.equal(refused.status, "not-armed");
            assert.deepEqual(await captureScopedCheckpoint(current.composition, fence), before);
          } finally { await stale.discard(); }
          const canceled = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
          try {
            const opened = await canceled.routeStatefulCommit(fence, plan(), before.checkpoint);
            if (opened.status !== "armed") assert.fail(JSON.stringify(opened));
            await opened.lease.release();
            assert.equal((await callService(current.composition, slot, { request: 1 })).ok, false);
            assert.deepEqual(await captureScopedCheckpoint(current.composition, fence), before);
          } finally { await canceled.discard(); }
          const invalid = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
          try {
            const wrong = plan();
            wrong.cases[0]!.expected.count = 9;
            const opened = await invalid.routeStatefulCommit(fence, wrong, before.checkpoint);
            if (opened.status !== "armed") assert.fail(JSON.stringify(opened));
            const failed = await callService(current.composition, slot, { request: 1 });
            assert.equal(failed.ok, false);
            assert.equal(failed.reason, "replacement.stateful-output");
            assert.equal(failed.output, undefined);
            assert.equal(failed.stateCommit, undefined);
            assert.deepEqual(await captureScopedCheckpoint(current.composition, fence), before);
          } finally { await invalid.discard(); }
        }
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const frozen = plan();
          assert.throws(() => candidate.routeStatefulCommit(fence, { ...frozen, cases: [...frozen.cases, ...frozen.cases] },
            before.checkpoint), /exactly one/);
          const opening = candidate.routeStatefulCommit(fence, frozen, before.checkpoint);
          frozen.cases[0]!.expected.count = -1;
          assert.equal(fence.resume(), false);
          const opened = await opening;
          if (opened.status !== "armed") assert.fail(JSON.stringify(opened));
          assert.equal((await callService(current.composition, slot, null)).reason, "replacement.route-input");
          const nested: ReturnType<typeof callService>[] = [];
          assert.equal((await callService(current.composition, slot, { get request() {
            nested.push(callService(current.composition, slot, { request: 1 }));
            return 0;
          } })).reason, "replacement.route-input");
          assert.ok(nested.length > 0);
          for (const attempt of nested) assert.equal((await attempt).reason, "replacement.route-busy");
          const pending = callService(current.composition, slot, { request: 1 });
          assert.equal((await callService(current.composition, slot, { request: 1 })).reason, "replacement.route-busy");
          const releasing = opened.lease.release();
          assert.equal(fence.resume(), false);
          await read(current, otherSlot, 19);
          const reply = await pending;
          assert.equal(reply.stateCommit, expectedCommit, JSON.stringify(reply));
          assert.equal(reply.ok, expectedCommit === "committed");
          if (expectedCommit === "committed") {
            assert.deepEqual(reply.output, { count: 1 });
            assert.deepEqual(reply.routedRelease, { version: "1.4.0",
              artifactDigest: next.lock.modules.find(row => row.moduleId === target)?.artifactDigest });
          } else {
            assert.equal(reply.output, undefined);
            assert.equal(reply.routedRelease, undefined);
            assert.equal(reply.reason, expectedCommit === "rolled-back" ? "commit.write-unverified" : "commit.recovery-unverified");
          }
          const retired = await releasing;
          assert.equal(retired.candidateLeaseReleased, true);
          assert.equal(retired.candidateAfter.guests, 0);
          assert.equal(retired.candidateAfter.memoryBytes, 0);
          assert.equal(retired.candidateAfter.binaryBytes, 0);
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          assert.equal((await callService(current.composition, slot, { request: 1 })).ok, false);
          await read(current, otherSlot, 19);
        } finally { await candidate.discard(); }
        if (expectedCommit === "unresolved") {
          assert.equal(fence.resume(), false);
          assert.equal((await captureScopedCheckpoint(current.composition, fence)).status, "refused");
        } else {
          assert.equal(fence.resume(), true);
          await read(current, slot, expectedCommit === "committed" ? 1 : 0);
        }
        assert.equal(current.modules.find(row => row.moduleId === target)?.version, version);
      } finally { await current.shutdown(); }
      assert.deepEqual(readdirSync(leases), []);
    }
  } finally { removeOwnedTree(root); }
});

test("retained stateful window preserves every acknowledged prefix across multiple public requests", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-stateful-window-"));
  try {
    const { store, selection } = await setup(root, false, true);
    const next = await selection("1.4.0");
    const leases = join(store, ".cgp-store.composition-leases");
    for (const mode of ["complete", "cancel", "bad-second", "rollback-first", "unresolved-first"] as const) {
      const version = mode === "rollback-first" ? "1.2.0" : mode === "unresolved-first" ? "1.0.1" : "1.0.0";
      const original = await selection(version);
      const current = await openLockedWasmBaseline(store, original.profile, original.lock);
      try {
        const initial = await captureSave(current.composition);
        assert.equal((await restoreSave(current.composition, { ...initial.document,
          slices: initial.document.slices.filter(row => row.moduleId === other).map(row => ({ ...row, payload: { count: 19 } })),
        })).ok, true);
        const fence = beginScopedMaintenance(current.composition, [target]);
        const before = await captureScopedCheckpoint(current.composition, fence);
        if (before.status !== "captured") assert.fail(JSON.stringify(before));
        const plan = { slotId: slot, cases: [
          { input: { request: 1 }, expected: { count: 1 }, expectedTargetPayload: { count: 1 } },
          { input: { request: 2 }, expected: { count: mode === "bad-second" ? 9 : 2 }, expectedTargetPayload: { count: 2 } },
          { input: { request: 3 }, expected: { count: 3 }, expectedTargetPayload: { count: 3 } },
        ] };
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          assert.throws(() => candidate.routeStatefulWindow(fence, { ...plan, cases: plan.cases.slice(0, 1) },
            before.checkpoint), /2–16/);
          const opening = candidate.routeStatefulWindow(fence, plan, before.checkpoint);
          plan.cases[0]!.expected.count = -1;
          const opened = await opening;
          if (opened.status !== "armed") assert.fail(JSON.stringify(opened));
          assert.equal(opened.lease.totalRequests, 3);
          assert.equal(Object.hasOwn(opened.lease, "next"), false);
          const retainedLeases = readdirSync(leases).sort();
          assert.equal(retainedLeases.length, 2);
          assert.equal(fence.resume(), false);
          assert.equal((await callService(current.composition, slot, { request: 2 })).reason, "replacement.route-input");
          const first = callService(current.composition, slot, { request: 1 });
          assert.equal((await callService(current.composition, slot, { request: 1 })).reason, "replacement.route-busy");
          await read(current, otherSlot, 19);
          const firstReply = await first;
          let count = 0;
          if (mode === "rollback-first" || mode === "unresolved-first") {
            assert.equal(firstReply.ok, false, JSON.stringify(firstReply));
            assert.equal(firstReply.stateCommit, mode === "rollback-first" ? "rolled-back" : "unresolved");
            assert.equal(firstReply.output, undefined);
          } else {
            assert.equal(firstReply.ok, true, JSON.stringify(firstReply));
            assert.equal(firstReply.stateCommit, "committed");
            assert.deepEqual(firstReply.output, { count: 1 });
            assert.deepEqual(readdirSync(leases).sort(), retainedLeases);
            count = 1;
            assert.equal(fence.resume(), false);
            if (mode === "complete") {
              const second = await callService(current.composition, slot, { request: 2 });
              assert.equal(second.ok, true, JSON.stringify(second));
              assert.equal(second.stateCommit, "committed");
              assert.deepEqual(second.output, { count: 2 });
              assert.deepEqual(second.routedRelease, firstReply.routedRelease);
              assert.deepEqual(readdirSync(leases).sort(), retainedLeases);
              const third = callService(current.composition, slot, { request: 3 });
              const releasing = opened.lease.release();
              assert.equal((await callService(current.composition, slot, { request: 3 })).ok, false);
              const thirdReply = await third;
              assert.equal(thirdReply.ok, true, JSON.stringify(thirdReply));
              assert.deepEqual(thirdReply.output, { count: 3 });
              assert.equal(thirdReply.stateCommit, "committed");
              await releasing;
              count = 3;
            } else if (mode === "bad-second") {
              const failed = await callService(current.composition, slot, { request: 2 });
              assert.equal(failed.ok, false);
              assert.equal(failed.reason, "replacement.stateful-output");
              assert.equal(failed.output, undefined);
            }
          }
          const retired = await opened.lease.release();
          assert.equal(retired.candidateLeaseReleased, true);
          assert.equal(retired.candidateAfter.guests, 0);
          assert.equal(retired.candidateAfter.memoryBytes, 0);
          assert.equal(retired.candidateAfter.binaryBytes, 0);
          assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          assert.equal((await callService(current.composition, slot, { request: 3 })).ok, false);
          await read(current, otherSlot, 19);
          if (mode === "unresolved-first") {
            assert.equal(fence.resume(), false);
            assert.equal((await captureScopedCheckpoint(current.composition, fence)).status, "refused");
          } else {
            const after = await captureScopedCheckpoint(current.composition, fence);
            if (after.status !== "captured") assert.fail(JSON.stringify(after));
            assert.deepEqual(after.checkpoint.slices.find(row => row.moduleId === target)?.payload, { count });
            assert.equal(fence.resume(), true);
            await read(current, slot, count);
          }
        } finally { await candidate.discard(); }
      } finally { await current.shutdown(); }
      assert.deepEqual(readdirSync(leases), []);
    }
  } finally { removeOwnedTree(root); }
});

test("host retirement owns authentic terminal fence, runs shutdown once and preserves independent service", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-host-retire-"));
  try {
    const { store, selection } = await setup(root, false, true);
    const leases = join(store, ".cgp-store.composition-leases");
    for (const version of ["1.0.0", "1.0.2"] as const) {
      const original = await selection(version);
      const current = await openLockedWasmBaseline(store, original.profile, original.lock);
      const composition = current.composition;
      const backend = backendOf(composition) as WasmBackend;
      try {
        const initial = await captureSave(composition);
        assert.equal((await restoreSave(composition, { ...initial.document,
          slices: initial.document.slices.filter(row => row.moduleId === other).map(row => ({ ...row, payload: { count: 19 } })),
        })).ok, true);
        const fence = beginScopedMaintenance(composition, [target]);
        const checkpoint = await captureScopedCheckpoint(composition, fence);
        assert.equal(checkpoint.status, "captured");
        assert.equal((await retireScopedModule(composition, { ...fence }, target)).status, "refused");
        assert.equal((await retireScopedModule(composition, fence, other)).status, "refused");
        const independent = callService(composition, otherSlot, null);
        assert.equal((await retireScopedModule(composition, fence, target)).status, "refused");
        assert.equal((await independent).ok, true);
        const before = backend.resourceUsage();
        const oldPayload = composition.contributions.find(row => row.moduleId === target)!.payload;
        const retirement = retireScopedModule(composition, fence, target);
        assert.equal(fence.resume(), false);
        assert.equal((await callService(composition, otherSlot, null)).ok, false);
        const report = await retirement;
        assert.equal(report.status, version === "1.0.0" ? "retired" : "unresolved", JSON.stringify(report));
        const after = backend.resourceUsage();
        assert.equal(after.guests, before.guests - 1);
        assert.equal(after.memoryBytes, before.memoryBytes - 65536);
        assert.ok(after.binaryBytes < before.binaryBytes);
        assert.equal(backend.openSessions(), 1);
        assert.equal(composition.quiesced, false);
        assert.equal((await fence.drain(0)).status, "inactive");
        assert.equal(fence.resume(), false);
        assert.equal((await retireScopedModule(composition, fence, target)).status, "refused");
        assert.equal((await callService(composition, slot, null)).ok, false);
        assert.equal((await sessionOf(composition).callPayload(oldPayload, [null])).ok, false);
        assert.equal((await captureSave(composition)).ok, false);
        assert.equal((await captureScopedCheckpoint(composition, fence)).status, "refused");
        await read(current, otherSlot, 19);
        assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
        const stopped = await current.shutdown();
        assert.equal(stopped.order.includes(target), false);
        assert.equal(composition.trace.filter(row => row === target + ":shutdown").length, 1);
        assert.equal(stopped.diagnostics.some(row => row.moduleId === target && row.severity === "error"), version === "1.0.2");
        assert.equal(backend.resourceUsage().guests, 0);
        assert.equal(backend.resourceUsage().memoryBytes, 0);
        assert.equal(backend.resourceUsage().binaryBytes, 0);
      } finally { await current.shutdown(); }
      assert.deepEqual(readdirSync(leases), []);
    }
  } finally { removeOwnedTree(root); }
});

test("permanent read-only cutover retires original executable and repeats qualified requests until source shutdown", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-permanent-service-"));
  try {
    const { store, selection } = await setup(root, true, true);
    const next = await selection("1.1.0");
    const leases = join(store, ".cgp-store.composition-leases");
    for (const mode of ["shutdown", "explicit-release", "bad-qualification", "shutdown-fault"] as const) {
      const original = await selection(mode === "shutdown-fault" ? "1.0.2" : "1.0.0");
      const current = await openLockedWasmBaseline(store, original.profile, original.lock);
      const composition = current.composition;
      const sourceBackend = backendOf(composition) as WasmBackend;
      try {
        const initial = await captureSave(composition);
        assert.equal((await restoreSave(composition, { ...initial.document,
          slices: initial.document.slices.filter(row => row.moduleId === other).map(row => ({ ...row, payload: { count: 19 } })),
        })).ok, true);
        const fence = beginScopedMaintenance(composition, [target]);
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        const plan = { slotId: slot, cases: [{ input: null, expected: { count: mode === "bad-qualification" ? 9 : 0 } },
          { input: { request: 1 }, expected: { count: 0 } }] };
        const before = sourceBackend.resourceUsage();
        const opened = await candidate.cutoverService(fence, plan);
        if (mode === "bad-qualification" || mode === "shutdown-fault") {
          if (opened.status !== "not-cutover") assert.fail(JSON.stringify(opened));
          assert.equal(opened.source, mode === "bad-qualification" ? "unchanged" : "terminal");
          assert.equal(opened.candidateAfter.guests, 0);
          assert.equal(fence.resume(), mode === "bad-qualification");
          await read(current, otherSlot, 19);
          if (mode === "bad-qualification") await read(current, slot, 0);
          else assert.equal((await callService(composition, slot, null)).ok, false);
          await candidate.discard();
        } else {
          if (opened.status !== "cutover") assert.fail(JSON.stringify(opened));
          assert.equal(sourceBackend.resourceUsage().guests, before.guests - 1);
          assert.equal(sourceBackend.resourceUsage().memoryBytes, before.memoryBytes - 65536);
          assert.equal(composition.trace.filter(row => row === target + ":shutdown").length, 1);
          assert.equal(fence.resume(), false);
          assert.equal(readdirSync(leases).length, 2);
          assert.equal((await callService(composition, slot, { request: 2 })).reason, "replacement.route-input");
          const first = callService(composition, slot, null);
          assert.equal((await callService(composition, slot, null)).reason, "replacement.route-busy");
          const reply = await first;
          assert.equal(reply.ok, true, JSON.stringify(reply));
          assert.deepEqual(reply.routedRelease, { version: "1.1.0",
            artifactDigest: next.lock.modules.find(row => row.moduleId === target)?.artifactDigest });
          // Beyond the original finite maximum, repeated qualified inputs
          // still execute the retained candidate, not the retired source.
          for (let i = 0; i < 18; i++) {
            const nextReply = await callService(composition, slot, i % 2 ? null : { request: 1 });
            assert.equal(nextReply.ok, true, JSON.stringify(nextReply));
            assert.deepEqual(nextReply.output, { count: 0 });
            assert.deepEqual(nextReply.routedRelease, reply.routedRelease);
          }
          await read(current, otherSlot, 19);
          assert.equal((await captureSave(composition)).ok, false);
          if (mode === "explicit-release") {
            const pending = callService(composition, slot, null);
            const releasing = opened.lease.release();
            assert.equal((await pending).ok, true);
            assert.equal((await releasing).candidateAfter.guests, 0);
            assert.equal(fence.resume(), false);
            assert.equal((await callService(composition, slot, null)).ok, false);
            await read(current, otherSlot, 19);
            await candidate.discard();
          } else {
            // No caller-side candidate release: source shutdown owns cleanup.
            await current.shutdown();
            assert.deepEqual(readdirSync(leases), []);
            assert.equal((await opened.lease.release()).candidateAfter.guests, 0);
          }
        }
      } finally { await current.shutdown(); }
      assert.deepEqual(readdirSync(leases), []);
    }
  } finally { removeOwnedTree(root); }
});

test("permanent stateful cutover owns evolving state and preserves verified prefix after failure or release", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-permanent-stateful-"));
  try {
    const { store, selection } = await setup(root, false, true);
    const next = await selection("1.4.0");
    const original = await selection("1.0.0");
    const leases = join(store, ".cgp-store.composition-leases");
    for (const mode of ["complete", "bad-second", "bad-qualification", "release"] as const) {
      const current = await openLockedWasmBaseline(store, original.profile, original.lock);
      const composition = current.composition;
      const sourceBackend = backendOf(composition) as WasmBackend;
      try {
        const initial = await captureSave(composition);
        assert.equal((await restoreSave(composition, { ...initial.document,
          slices: initial.document.slices.filter(row => row.moduleId === other).map(row => ({ ...row, payload: { count: 19 } })),
        })).ok, true);
        const fence = beginScopedMaintenance(composition, [target]);
        const before = await captureScopedCheckpoint(composition, fence);
        if (before.status !== "captured") assert.fail(JSON.stringify(before));
        const qualification = { slotId: slot, cases: [{ input: null,
          expected: { count: mode === "bad-qualification" ? 9 : 1 }, expectedTargetPayload: { count: 1 } }] };
        const requests = { slotId: slot, cases: [
          { input: { request: 1 }, expected: { count: 1 }, expectedTargetPayload: { count: 1 } },
          { input: { request: 2 }, expected: { count: mode === "bad-second" ? 9 : 2 }, expectedTargetPayload: { count: 2 } },
          { input: { request: 3 }, expected: { count: 3 }, expectedTargetPayload: { count: 3 } },
        ] };
        const oldUsage = sourceBackend.resourceUsage();
        const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
        try {
          const opening = candidate.cutoverStateful(fence, qualification, requests, before.checkpoint);
          requests.cases[0]!.expected.count = -1;
          const opened = await opening;
          if (mode === "bad-qualification") {
            if (opened.status !== "not-cutover") assert.fail(JSON.stringify(opened));
            assert.equal(opened.source, "unchanged");
            assert.equal(opened.candidateAfter.guests, 0);
            assert.equal(fence.resume(), true);
            await read(current, slot, 0);
            continue;
          }
          if (opened.status !== "cutover") assert.fail(JSON.stringify(opened));
          assert.equal(sourceBackend.resourceUsage().guests, oldUsage.guests - 1);
          assert.equal(composition.trace.filter(row => row === target + ":shutdown").length, 1);
          assert.equal(readdirSync(leases).length, 2);
          assert.equal(fence.resume(), false);
          assert.equal(opened.lease.totalRequests, 3);
          assert.equal(opened.lease.checkpoint().sequence, 0);
          assert.deepEqual(opened.lease.checkpoint().target.payload, { count: 0 });
          assert.equal((await callService(composition, slot, { request: 2 })).reason, "replacement.route-input");
          const first = callService(composition, slot, { request: 1 });
          assert.equal((await callService(composition, slot, { request: 1 })).reason, "replacement.route-busy");
          const reply = await first;
          assert.equal(reply.ok, true, JSON.stringify(reply));
          assert.deepEqual(reply.output, { count: 1 });
          assert.deepEqual(reply.routedRelease, opened.lease.checkpoint().release);
          assert.equal(reply.stateCommit, undefined);
          assert.equal(opened.lease.checkpoint().sequence, 1);
          const copy = opened.lease.checkpoint();
          copy.target.payload = { count: 99 };
          assert.deepEqual(opened.lease.checkpoint().target.payload, { count: 1 });
          await read(current, otherSlot, 19);
          let count = 1;
          if (mode === "complete") {
            for (const index of [2, 3]) {
              const step = await callService(composition, slot, { request: index });
              assert.equal(step.ok, true, JSON.stringify(step));
              assert.deepEqual(step.output, { count: index });
              assert.deepEqual(step.routedRelease, reply.routedRelease);
            }
            count = 3;
            assert.equal((await callService(composition, slot, { request: 3 })).reason, "replacement.route-exhausted");
            assert.equal(readdirSync(leases).length, 2);
          } else if (mode === "bad-second") {
            const failed = await callService(composition, slot, { request: 2 });
            assert.equal(failed.ok, false);
            assert.equal(failed.reason, "replacement.stateful-output");
            assert.equal(failed.output, undefined);
            assert.deepEqual(readdirSync(leases), [current.leaseId + ".json"]);
          }
          assert.equal(opened.lease.checkpoint().sequence, count);
          assert.deepEqual(opened.lease.checkpoint().target.payload, { count });
          assert.equal((await captureSave(composition)).ok, false);
          if (mode === "complete") await current.shutdown();
          else {
            assert.equal((await opened.lease.release()).candidateAfter.guests, 0);
            assert.equal((await callService(composition, slot, null)).ok, false);
            await read(current, otherSlot, 19);
          }
          assert.deepEqual(opened.lease.checkpoint().target.payload, { count });
          assert.equal((await opened.lease.release()).candidateAfter.guests, 0);
          const recovered = await verifyCutoverRecovery(store, next.profile, next.lock, opened.lease.journalId, count);
          assert.deepEqual(recovered.checkpoint, opened.lease.checkpoint());
          await assert.rejects(verifyCutoverRecovery(store, next.profile, next.lock, opened.lease.journalId, count - 1), /stale or incomplete/);
          await assert.rejects(verifyCutoverRecovery(store, original.profile, original.lock, opened.lease.journalId, count), /persisted exact release/);
          const lastFile = join(store, opened.lease.journalId, count + ".json");
          const bytes = readFileSync(lastFile);
          writeFileSync(lastFile, Buffer.concat([bytes, Buffer.from(" ")]));
          await assert.rejects(verifyCutoverRecovery(store, next.profile, next.lock, opened.lease.journalId, count), /digest differs/);
          writeFileSync(lastFile, bytes);
          assert.equal(fence.resume(), false);
        } finally { await candidate.discard(); }
      } finally { await current.shutdown(); }
      assert.deepEqual(readdirSync(leases), []);
    }
  } finally { removeOwnedTree(root); }
});

test("failed stateful replacement reattaches from exact persisted prefix without restarting original", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-live-recovery-"));
  try {
    const { store, selection } = await setup(root, false, true);
    const original = await selection("1.0.0");
    const next = await selection("1.4.0");
    const leases = join(store, ".cgp-store.composition-leases");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const composition = current.composition;
    const source = backendOf(composition) as WasmBackend;
    try {
      const initial = await captureSave(composition);
      assert.equal((await restoreSave(composition, { ...initial.document,
        slices: initial.document.slices.filter(row => row.moduleId === other).map(row => ({ ...row, payload: { count: 19 } })),
      })).ok, true);
      const fence = beginScopedMaintenance(composition, [target]);
      const before = await captureScopedCheckpoint(composition, fence);
      if (before.status !== "captured") assert.fail(JSON.stringify(before));
      const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
      try {
        const row = (n: number, expected = n) => ({ input: { request: n }, expected: { count: expected }, expectedTargetPayload: { count: n } });
        const opened = await candidate.cutoverStateful(fence, { slotId: slot, cases: [row(1)] },
          { slotId: slot, cases: [row(1), row(2, 9)] }, before.checkpoint);
        if (opened.status !== "cutover") assert.fail(JSON.stringify(opened));
        const continuation = { slotId: slot, cases: [row(2), row(3)] };
        await assert.rejects(opened.lease.recover(0, continuation), /continuation refused/);
        assert.equal((await callService(composition, slot, { request: 1 })).ok, true);
        assert.equal((await callService(composition, slot, { request: 2 })).ok, false);
        assert.equal(opened.lease.checkpoint().sequence, 1);
        assert.equal(readdirSync(leases).length, 1);
        const originalGuests = source.resourceUsage().guests;
        await assert.rejects(opened.lease.recover(0, continuation), /continuation refused/);
        const recovery = opened.lease.recover(1, continuation);
        await assert.rejects(opened.lease.recover(1, continuation), /continuation refused/);
        const recovered = await recovery;
        assert.equal(recovered.journalId, opened.lease.journalId);
        assert.equal(recovered.checkpoint().sequence, 1);
        assert.deepEqual(recovered.checkpoint().target.payload, { count: 1 });
        assert.equal(readdirSync(leases).length, 2);
        assert.equal((await callService(composition, slot, { request: 1 })).reason, "replacement.route-input");
        const second = callService(composition, slot, { request: 2 });
        assert.equal((await callService(composition, slot, { request: 2 })).reason, "replacement.route-busy");
        const result = await second;
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(result.output, { count: 2 });
        assert.deepEqual(result.routedRelease, recovered.checkpoint().release);
        assert.deepEqual((await callService(composition, slot, { request: 3 })).output, { count: 3 });
        assert.equal(recovered.checkpoint().sequence, 3);
        assert.equal((await callService(composition, slot, { request: 3 })).reason, "replacement.route-exhausted");
        assert.equal(source.resourceUsage().guests, originalGuests);
        assert.equal(composition.trace.filter(row => row === target + ":shutdown").length, 1);
        assert.equal(fence.resume(), false);
        await read(current, otherSlot, 19);
        await current.shutdown();
        assert.equal((await recovered.release()).candidateAfter.guests, 0);
        assert.deepEqual(readdirSync(leases), []);
        assert.deepEqual((await verifyCutoverRecovery(store, next.profile, next.lock, recovered.journalId, 3)).checkpoint, recovered.checkpoint());
        await assert.rejects(opened.lease.recover(1, continuation), /continuation refused/);
      } finally { await candidate.discard(); }
    } finally { await current.shutdown(); }
    assert.deepEqual(readdirSync(leases), []);
  } finally { removeOwnedTree(root); }
});

test("stateful continuation extends verified workloads and recovers successive failed owners", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cgp-extensible-recovery-"));
  try {
    const { store, selection } = await setup(root, false, true);
    const original = await selection("1.0.0");
    const next = await selection("1.5.0");
    const leases = join(store, ".cgp-store.composition-leases");
    const current = await openLockedWasmBaseline(store, original.profile, original.lock);
    const composition = current.composition;
    try {
      const initial = await captureSave(composition);
      assert.equal((await restoreSave(composition, { ...initial.document,
        slices: initial.document.slices.filter(row => row.moduleId === other).map(row => ({ ...row, payload: { count: 19 } })),
      })).ok, true);
      const fence = beginScopedMaintenance(composition, [target]);
      const before = await captureScopedCheckpoint(composition, fence);
      if (before.status !== "captured") assert.fail(JSON.stringify(before));
      const candidate = await prepareLockedWasmReplacement(current, next.profile, next.lock, target);
      try {
        const row = (n: number, expected = n % 10) => ({ input: { request: n }, expected: { count: expected }, expectedTargetPayload: { count: n % 10 } });
        const plan = (...cases: ReturnType<typeof row>[]) => ({ slotId: slot, cases });
        const opened = await candidate.cutoverStateful(fence, plan(row(1)), plan(row(1)), before.checkpoint);
        if (opened.status !== "cutover") assert.fail(JSON.stringify(opened));
        assert.throws(() => opened.lease.extend(0, plan(row(2))), /extension refused/);
        assert.equal((await callService(composition, slot, { request: 1 })).ok, true);
        assert.throws(() => opened.lease.extend(0, plan(row(2))), /extension refused/);
        assert.throws(() => opened.lease.extend(1, plan(row(1))), /requires state changes/);
        const more = plan(row(2), row(3, 9));
        assert.equal(opened.lease.extend(1, more), 3);
        more.cases[0]!.expected.count = 99;
        const second = callService(composition, slot, { request: 2 });
        assert.throws(() => opened.lease.extend(1, plan(row(3))), /extension refused/);
        assert.deepEqual((await second).output, { count: 2 });
        assert.equal((await callService(composition, slot, { request: 3 })).ok, false);
        assert.equal(readdirSync(leases).length, 1);
        const recovered = await opened.lease.recover(2, plan(row(3)));
        assert.deepEqual((await callService(composition, slot, { request: 3 })).output, { count: 3 });
        assert.equal(recovered.extend(3, plan(row(4), row(5, 9))), 3);
        assert.deepEqual((await callService(composition, slot, { request: 4 })).output, { count: 4 });
        assert.equal((await callService(composition, slot, { request: 5 })).ok, false);
        assert.equal(recovered.checkpoint().sequence, 4);
        assert.equal(readdirSync(leases).length, 1);
        await assert.rejects(recovered.recover(3, plan(row(5))), /continuation refused/);
        const final = await recovered.recover(4, plan(row(5)));
        await assert.rejects(recovered.recover(4, plan(row(5))), /continuation refused/);
        assert.deepEqual((await callService(composition, slot, { request: 5 })).output, { count: 5 });
        assert.equal(final.extend(5, plan(...Array.from({ length: 15 }, (_, i) => row(i + 6)))), 16);
        for (let n = 6; n <= 20; n++) {
          const reply = await callService(composition, slot, { request: n });
          assert.equal(reply.ok, true, JSON.stringify(reply));
          assert.deepEqual(reply.output, { count: n % 10 });
        }
        assert.equal(final.checkpoint().sequence, 20);
        assert.equal(final.journalId, opened.lease.journalId);
        assert.equal((await callService(composition, slot, { request: 21 })).reason, "replacement.route-exhausted");
        await read(current, otherSlot, 19);
        assert.equal(composition.trace.filter(row => row === target + ":shutdown").length, 1);
        assert.equal(fence.resume(), false);
        await current.shutdown();
        assert.equal((await final.release()).candidateAfter.guests, 0);
        assert.deepEqual(readdirSync(leases), []);
        assert.deepEqual((await verifyCutoverRecovery(store, next.profile, next.lock, final.journalId, 20)).checkpoint, final.checkpoint());
      } finally { await candidate.discard(); }
    } finally { await current.shutdown(); }
  } finally { removeOwnedTree(root); }
});
