import assert from "node:assert/strict";
import test from "node:test";
import { compose, sessionOf, type ModulePackage } from "./host.ts";
import { IN_PROCESS_POLICY } from "./backend.ts";
import { callService, publish, runPipeline } from "./dispatch.ts";
import { captureSave, captureScopedCheckpoint, commitPinnedScopedTarget, restoreSave } from "./save.ts";
import { admitScopedStep, beginScopedMaintenance, pinScopedMaintenance } from "./scoped-maintenance.ts";

const owner = "org.example.owner";
const target = "org.example.target";
const peer = "org.example.peer";
const independent = "org.example.independent";
const isolatedOwner = "org.example.isolated-owner";
const ask = "example.ask";
const pipe = "example.pipe";
const events = "example.events";
const other = "example.other";
function manifest(moduleId: string, fields: object = {}) {
  return { moduleId, name: moduleId, version: "1.0.0", moduleApi: "^1.0.0", ...fields };
}
function exposed(slotId: string, kind: string, extra: object = {}) {
  return { slotId, contract: slotId, contractVersion: "1.0.0", kind, ...extra };
}
function connect(slot: string) { return { slot, contract: slot + "/1" }; }
function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
async function fixture() {
  const entered = latch();
  const proceed = latch();
  const saveEntered = latch();
  const saveProceed = latch();
  let calls = 0;
  let peerCalls = 0;
  let otherCalls = 0;
  let holdSave = false;
  let invalidExport = false;
  let otherExports = 0;
  const packages: ModulePackage[] = [
    { manifest: manifest(owner, { exposesSlots: [
      exposed(ask, "service"), exposed(pipe, "pipeline"), exposed(events, "subscriber"),
    ] }) },
    { manifest: manifest(target, { connectsTo: [ask, pipe, events].map(connect), save: { version: "1.0.0" } }),
      implementation: {
        register(ctx) {
          ctx.contribute(ask, { id: "answer", payload: async (value: unknown) => {
            calls++;
            if (value === "hold") { entered.release(); await proceed.promise; }
            return value;
          } });
          ctx.contribute(pipe, { id: "fold", order: 1, payload: (value: unknown) => Number(value) + 1 });
          ctx.contribute(events, { id: "event", order: 1, payload: () => { calls++; } });
        },
        async exportState() {
          if (holdSave) { saveEntered.release(); await saveProceed.promise; }
          return invalidExport ? { calls, invalid: undefined } : { calls };
        },
        importState() {},
      },
    },
    { manifest: manifest(peer, { connectsTo: [pipe, events].map(connect) }),
      implementation: { register(ctx) {
        ctx.contribute(pipe, { id: "peer-fold", order: 2, payload: (value: unknown) => { peerCalls++; return Number(value) * 2; } });
        ctx.contribute(events, { id: "peer-event", order: 2, payload: () => { peerCalls++; } });
      } },
    },
    { manifest: manifest(isolatedOwner, { exposesSlots: [exposed(other, "service", { mutates: false })] }) },
    { manifest: manifest(independent, { connectsTo: [connect(other)], save: { version: "1.0.0" } }),
      implementation: { register(ctx) {
        ctx.contribute(other, { id: "independent", payload: () => ++otherCalls });
      }, exportState() { otherExports++; return { otherCalls }; }, importState() {} },
    },
  ];
  const result = await compose(packages, { policy: IN_PROCESS_POLICY });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return { result, entered, proceed, saveEntered, saveProceed, holdSave: () => { holdSave = true; },
    counts: () => ({ calls, peerCalls, otherCalls }), invalidExport: () => { invalidExport = true; }, otherExports: () => otherExports };
}

test("scoped fence drains admitted and queued service calls, blocks whole shared routes, leaves independent read-only service available", { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    const pending = callService(f.result, ask, "hold");
    await f.entered.promise;
    const queued = callService(f.result, ask, "queued");
    const fence = beginScopedMaintenance(f.result, [target]);
    try {
      assert.deepEqual(fence.modules, [owner, peer, target].sort());
      assert.deepEqual(fence.slots, [ask, pipe, events].sort());
      assert.throws(() => beginScopedMaintenance(f.result, [independent]), /already held/);
      assert.deepEqual(await fence.drain(0), { status: "pending", pending: 2 });
      assert.deepEqual(await fence.drain(5), { status: "pending", pending: 2 });
      assert.equal((await callService(f.result, ask, "new")).ok, false);
      assert.deepEqual((await publish(f.result, events, null)).deliveries, []);
      const blocked = await runPipeline(f.result, pipe, 4);
      assert.equal(blocked.ok, false);
      assert.equal(blocked.output, 4);
      assert.deepEqual(blocked.stages, []);
      assert.deepEqual(f.counts(), { calls: 1, peerCalls: 0, otherCalls: 0 });
      assert.equal((await callService(f.result, other, null)).output, 1);
      assert.equal((await captureSave(f.result)).notices[0]?.code, "save.maintenance");
      assert.equal((await restoreSave(f.result, {})).notices[0]?.code, "save.maintenance");
      f.proceed.release();
      assert.equal((await pending).output, "hold");
      assert.equal((await queued).output, "queued");
      assert.deepEqual(await fence.drain(500), { status: "drained", pending: 0 });
      assert.equal((await callService(f.result, ask, "still blocked")).ok, false);
      assert.equal(fence.resume(), true);
      assert.equal((await runPipeline(f.result, pipe, 4)).output, 10);
      assert.equal((await publish(f.result, events, null)).ok, true);
      assert.equal((await callService(f.result, ask, "resumed")).output, "resumed");
      const next = beginScopedMaintenance(f.result, [target]);
      try {
        assert.equal(fence.resume(), false);
        assert.equal((await fence.drain()).status, "inactive");
        assert.equal((await callService(f.result, ask, null)).ok, false);
      } finally { next.resume(); }
    } finally { f.proceed.release(); fence.resume(); }
  } finally { f.proceed.release(); await f.result.shutdown(); }
});

test("a pre-admitted save is counted, new saves refuse, explicit resume invalidates old drain", { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    f.holdSave();
    const capture = captureSave(f.result);
    await f.saveEntered.promise;
    const fence = beginScopedMaintenance(f.result, [target]);
    try {
      assert.deepEqual(await fence.drain(0), { status: "pending", pending: 1 });
      assert.equal((await captureSave(f.result)).ok, false);
      assert.equal((await callService(f.result, other, null)).ok, true);
      const waiting = fence.drain(500);
      assert.equal(fence.resume(), true);
      f.saveProceed.release();
      assert.equal((await capture).ok, true);
      assert.equal((await waiting).status, "inactive");
    } finally { f.saveProceed.release(); fence.resume(); }
  } finally { f.saveProceed.release(); await f.result.shutdown(); }
});

test("maintenance refuses unknown targets, invalid waits, and inactive compositions", async () => {
  const f = await fixture();
  try {
    assert.throws(() => beginScopedMaintenance(f.result, ["org.example.unknown"]), /known changed module/);
    const fence = beginScopedMaintenance(f.result, [target]);
    await assert.rejects(fence.drain(-1), /timeout/);
    assert.equal((await fence.drain(0)).status, "drained");
    await f.result.shutdown();
    assert.equal((await fence.drain(0)).status, "inactive");
    fence.resume();
    assert.throws(() => beginScopedMaintenance(f.result, [target]), /live composition/);
  } finally { await f.result.shutdown(); }
});

test("multi-operation admissions exclude maintenance until every step settles", async () => {
  const f = await fixture();
  try {
    const first = admitScopedStep(f.result);
    const second = admitScopedStep(f.result);
    assert.ok(first && second);
    try {
      assert.throws(() => beginScopedMaintenance(f.result, [target]), /steps to settle/);
      first();
      first();
      assert.throws(() => beginScopedMaintenance(f.result, [target]), /steps to settle/);
      second();
      const fence = beginScopedMaintenance(f.result, [target]);
      try {
        assert.equal(admitScopedStep(f.result), undefined);
        assert.deepEqual(await fence.drain(0), { status: "drained", pending: 0 });
        assert.equal((await callService(f.result, other, null)).ok, true);
      } finally { fence.resume(); }
      const later = admitScopedStep(f.result);
      assert.ok(later);
      later();
    } finally { first(); second(); }
  } finally { await f.result.shutdown(); }
});

test("retained direct session cannot bypass maintenance and promise-valued payloads keep admission until settled", { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    const session = sessionOf(f.result);
    assert.equal(sessionOf(f.result), session);
    const payload = f.result.contributions.find(row => row.slotId === ask)?.payload;
    const receipt = await session.callPayload(payload, ["hold"]);
    assert.equal(receipt.ok, true);
    if (!receipt.ok) assert.fail("payload refused before maintenance");
    await f.entered.promise;
    assert.throws(() => beginScopedMaintenance(f.result, [target]), /outstanding direct calls/);
    f.proceed.release();
    assert.equal(await receipt.value, "hold");
    const fence = beginScopedMaintenance(f.result, [target]);
    try {
      const refused = await session.callPayload(payload, ["direct"]);
      assert.equal(refused.ok, false);
      if (!refused.ok && refused.code === "threw") assert.match(String(refused.error), /scoped maintenance/);
      else assert.fail("direct execution was not refused");
      let invoked = 0;
      const hook = await session.invoke({ moduleId: target, hook: "exportState",
        implementation: { exportState() { invoked++; return {}; } }, args: [] });
      assert.equal(hook.ok, false);
      assert.equal(invoked, 0);
      await assert.rejects(session.release(), /scoped maintenance/);
      assert.equal(f.counts().calls, 1);
      assert.equal((await callService(f.result, other, null)).output, 1);
      assert.deepEqual(await fence.drain(0), { status: "drained", pending: 0 });
    } finally { fence.resume(); }
    const again = await session.callPayload(payload, ["again"]);
    assert.equal(again.ok, true);
    if (again.ok) assert.equal(await again.value, "again");
  } finally { f.proceed.release(); await f.result.shutdown(); }
});

test("direct hook admission survives rejection and shutdown invalidates held maintenance", { timeout: 5000 }, async () => {
  const f = await fixture();
  const gate = latch();
  const entered = latch();
  try {
    const session = sessionOf(f.result);
    const pending = session.invoke({ moduleId: target, hook: "exportState",
      implementation: { async exportState() { entered.release(); await gate.promise; throw Error("controlled hook rejection"); } },
      args: [] });
    await entered.promise;
    assert.throws(() => beginScopedMaintenance(f.result, [target]), /outstanding direct calls/);
    gate.release();
    const failed = await pending;
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.match(String(failed.error), /controlled hook rejection/);
    const fence = beginScopedMaintenance(f.result, [target]);
    await f.result.shutdown();
    assert.equal((await fence.drain(0)).status, "inactive");
    assert.equal(fence.resume(), false);
    assert.match((await callService(f.result, ask, null)).reason ?? "", /shut down/);
  } finally { gate.release(); await f.result.shutdown(); }
});

test("a direct release cannot produce a falsely drained maintenance session", async () => {
  const f = await fixture();
  try {
    await sessionOf(f.result).release();
    assert.throws(() => beginScopedMaintenance(f.result, [target]), /unreleased session/);
  } finally { await f.result.shutdown(); }
});

test("scoped checkpoint requires a real drained handle and keeps only affected slices while independent service runs", { timeout: 5000 }, async () => {
  const f = await fixture();
  const foreign = await fixture();
  try {
    const running = callService(f.result, ask, "hold");
    await f.entered.promise;
    const fence = beginScopedMaintenance(f.result, [target]);
    try {
      assert.equal((await captureScopedCheckpoint(f.result, fence)).status, "refused");
      assert.equal((await captureScopedCheckpoint(foreign.result, fence)).status, "refused");
      assert.equal((await captureScopedCheckpoint(f.result, { ...fence })).status, "refused");
      f.proceed.release();
      assert.equal((await running).ok, true);
      assert.deepEqual(await fence.drain(500), { status: "drained", pending: 0 });
      f.holdSave();
      const capture = captureScopedCheckpoint(f.result, fence);
      await f.saveEntered.promise;
      assert.equal(fence.resume(), false);
      assert.deepEqual(await fence.drain(0), { status: "pending", pending: 1 });
      assert.equal((await captureScopedCheckpoint(f.result, fence)).status, "refused");
      assert.equal((await captureSave(f.result)).ok, false);
      assert.equal((await callService(f.result, other, null)).output, 1);
      assert.equal((await callService(f.result, ask, null)).ok, false);
      f.saveProceed.release();
      const report = await capture;
      assert.equal(report.status, "captured", JSON.stringify(report));
      if (report.status !== "captured") assert.fail("scope not captured");
      assert.deepEqual(report.checkpoint, {
        kind: "scoped-checkpoint/1", foundationsApi: f.result.foundationsApi,
        profileName: f.result.profileName, fingerprint: f.result.fingerprint,
        modules: [owner, peer, target].sort(),
        slices: [{ moduleId: target, version: "1.0.0", payload: { calls: 1 } }],
      });
      assert.equal(f.otherExports(), 0);
      assert.equal(fence.resume(), true);
      assert.equal((await restoreSave(f.result, report.checkpoint)).ok, false);
      assert.equal((await captureScopedCheckpoint(f.result, fence)).status, "refused");
      assert.equal((await callService(f.result, ask, "resumed")).ok, true);
    } finally { f.proceed.release(); f.saveProceed.release(); fence.resume(); }
  } finally {
    f.proceed.release(); f.saveProceed.release();
    await f.result.shutdown(); await foreign.result.shutdown();
  }
});

test("scoped capture refuses graph changes, loses authority on shutdown, and never returns partial failed checkpoints", { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    const fence = beginScopedMaintenance(f.result, [target]);
    const row = f.result.contributions.find(item => item.slotId === ask)!;
    const payload = row.payload;
    try {
      row.payload = () => "substitution";
      assert.equal((await fence.drain(0)).status, "inactive");
      assert.equal((await captureScopedCheckpoint(f.result, fence)).status, "refused");
    } finally { row.payload = payload; fence.resume(); }
    const next = beginScopedMaintenance(f.result, [target]);
    try {
      f.invalidExport();
      const failed = await captureScopedCheckpoint(f.result, next);
      assert.equal(failed.status, "failed");
      assert.equal("checkpoint" in failed, false);
      assert.equal(failed.notices[0]?.code, "save.not-json");
      assert.equal(next.resume(), true);
    } finally { next.resume(); }
    const last = beginScopedMaintenance(f.result, [target]);
    f.holdSave();
    const capture = captureScopedCheckpoint(f.result, last);
    await f.saveEntered.promise;
    await f.result.shutdown();
    f.saveProceed.release();
    const lost = await capture;
    assert.equal(lost.status, "failed");
    assert.equal("checkpoint" in lost, false);
    assert.equal(last.resume(), false);
  } finally { f.saveProceed.release(); await f.result.shutdown(); }
});

test("private scoped write verifies compensation and latches unresolved recovery", { timeout: 5000 }, async () => {
  for (const mode of ["commit", "rollback", "unresolved"] as const) {
    let value = 7;
    let writes = 0;
    let unaffectedExports = 0;
    const result = await compose([
      { manifest: manifest(owner, { exposesSlots: [exposed(ask, "service")] }) },
      { manifest: manifest(target, { connectsTo: [connect(ask)], save: { version: "1.0.0" } }),
        implementation: {
          register(ctx) { ctx.contribute(ask, { id: "value", payload: () => value }); },
          exportState() { return { value }; },
          importState(_ctx, payload) {
            writes++;
            if (mode === "unresolved" && writes === 2) return;
            value = (payload as { value: number }).value;
            if (mode !== "commit" && writes === 1) throw Error("controlled write failure");
          },
        } },
      { manifest: manifest(isolatedOwner, { exposesSlots: [exposed(other, "service", { mutates: false })] }) },
      { manifest: manifest(independent, { connectsTo: [connect(other)], save: { version: "1.0.0" } }),
        implementation: {
          register(ctx) { ctx.contribute(other, { id: "other", payload: () => 19 }); },
          exportState() { unaffectedExports++; return { value: 19 }; }, importState() { assert.fail("unrelated import"); },
        } },
    ], { policy: IN_PROCESS_POLICY });
    try {
      assert.equal(result.ok, true);
      const fence = beginScopedMaintenance(result, [target]);
      const before = await captureScopedCheckpoint(result, fence);
      if (before.status !== "captured") assert.fail(JSON.stringify(before));
      const pin = pinScopedMaintenance(result, fence);
      assert.ok(pin);
      const next = { moduleId: target, version: "1.0.0", payload: { value: 9 } };
      try {
        const stale = { ...before.checkpoint, slices: [{ ...next, payload: { value: 0 } }] };
        assert.deepEqual(await commitPinnedScopedTarget(result, fence, pin, stale, next),
          { status: "refused", reason: "commit.precondition" });
        assert.deepEqual(await commitPinnedScopedTarget(result, { ...fence }, pin, before.checkpoint, next),
          { status: "refused", reason: "commit.authority" });
        assert.equal(writes, 0);
        assert.equal(fence.resume(), false);
        const report = await commitPinnedScopedTarget(result, fence, pin, before.checkpoint, next);
        assert.equal(report.status, mode === "commit" ? "committed" : mode === "rollback" ? "rolled-back" : "unresolved");
        assert.equal(value, mode === "rollback" ? 7 : 9);
        assert.equal(writes, mode === "commit" ? 1 : 2);
        assert.equal(unaffectedExports, 0);
        assert.equal((await callService(result, ask, null)).ok, false);
        assert.equal((await callService(result, other, null)).output, 19);
      } finally { pin.release(); }
      if (mode === "unresolved") {
        assert.equal(fence.resume(), false);
        assert.equal((await fence.drain(0)).status, "inactive");
        assert.equal(pinScopedMaintenance(result, fence), undefined);
        assert.equal((await captureScopedCheckpoint(result, fence)).status, "refused");
        assert.equal((await callService(result, ask, null)).ok, false);
        assert.equal((await callService(result, other, null)).output, 19);
      } else {
        assert.equal(fence.resume(), true);
        assert.equal((await callService(result, ask, null)).output, mode === "commit" ? 9 : 7);
      }
    } finally { await result.shutdown(); }
  }
});
