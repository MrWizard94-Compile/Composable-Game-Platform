import assert from "node:assert/strict";
import test from "node:test";
import {
  callService, captureSave, compose, IN_PROCESS_POLICY, rehearseReplacement, reviewReplacement,
  type ModulePackage, type CompositionResult,
} from "./index.ts";

const target = "org.example.counter";
const other = "org.example.independent";
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

type Options = {
  version?: string;
  saveVersion?: string;
  otherVersion?: string;
  contractVersion?: string;
  beforeImport?: (n: number) => Promise<void>;
  dropState?: boolean;
};
function packages(options: Options = {}): ModulePackage[] {
  function counter(id: string, name: string, version: string, main: boolean): ModulePackage {
    const slot = "example." + name;
    const contractVersion = main ? options.contractVersion ?? "1.0.0" : "1.0.0";
    return {
      manifest: {
        moduleId: id, name, version, moduleApi: "^1.0.0",
        save: { version: main ? options.saveVersion ?? "1.0.0" : "1.0.0" },
        exposesSlots: [{ slotId: slot, contract: slot, contractVersion, kind: "service", required: true }],
      },
      implementation: {
        register(ctx) {
          const value = { n: 0 };
          ctx.keep(value);
          ctx.contribute(slot, { id: "counter", payload(arg: unknown) {
            if (arg === "increment") value.n += 1;
            return value.n;
          } });
        },
        exportState(ctx) { return { n: (ctx.kept() as { n: number }).n }; },
        async importState(ctx, saved) {
          const n = (saved as { n: number }).n;
          if (main && options.beforeImport) await options.beforeImport(n);
          (ctx.kept() as { n: number }).n = main && options.dropState ? 0 : n;
        },
      },
    };
  }
  // Self-contributions require an explicit connection. Keep the two modules
  // independent, so the proof can observe an unaffected service.
  const items = [counter(target, "counter", options.version ?? "1.0.0", true),
    counter(other, "independent", options.otherVersion ?? "1.0.0", false)];
  for (const item of items) {
    const manifest = item.manifest as { exposesSlots: { slotId: string; contract: string }[]; connectsTo?: unknown };
    const slot = manifest.exposesSlots[0]!;
    manifest.connectsTo = [{ slot: slot.slotId, contract: slot.contract + "/1" }];
  }
  return items;
}
async function start(options: Options = {}): Promise<CompositionResult> {
  const result = await compose(packages(options), { policy: IN_PROCESS_POLICY });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return result;
}
async function count(result: CompositionResult, name: string, action = "read") {
  const reply = await callService(result, "example." + name, action);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.output;
}

test("checkpoint transfer preserves the running parent while candidate restore is held", { timeout: 10_000 }, async () => {
  const entered = deferred();
  const release = deferred();
  const current = await start();
  let candidate: CompositionResult | undefined;
  let rehearsal: ReturnType<typeof rehearseReplacement> | undefined;
  try {
    candidate = await start({ version: "1.1.0", async beforeImport(n) {
      if (n === 2) { entered.resolve(); await release.promise; }
    } });
    await count(current, "counter", "increment");
    await count(current, "counter", "increment");
    await count(current, "independent", "increment");
    const checkpoint = await captureSave(current);
    assert.equal(checkpoint.ok, true);
    rehearsal = rehearseReplacement(current, candidate, target, checkpoint);
    await Promise.race([entered.promise, rehearsal.then(result => { throw Error("Rehearsal ended early: " + JSON.stringify(result)); })]);
    assert.equal(await count(current, "independent", "increment"), 2);
    assert.equal(await count(current, "counter", "increment"), 3);
    release.resolve();
    const report = await rehearsal;
    assert.equal(report.status, "checkpoint-matched", JSON.stringify(report));
    if (report.status !== "checkpoint-matched") throw Error("Expected matching checkpoint");
    assert.deepEqual(report.restored, [target, other].sort());
    assert.equal(await count(candidate, "counter"), 2);
    assert.equal(await count(candidate, "independent"), 1);
    assert.equal(await count(current, "counter"), 3);
    assert.equal(await count(current, "independent"), 2);
    await candidate.shutdown();
    assert.equal(await count(current, "independent", "increment"), 3);
  } finally {
    release.resolve();
    if (rehearsal) await rehearsal;
    if (candidate) await candidate.shutdown();
    await current.shutdown();
  }
});

test("incompatible releases or checkpoints are refused before candidate restore", async () => {
  const current = await start();
  try {
    const checkpoint = await captureSave(current);
    assert.equal(reviewReplacement(current, current, target).ok, false);
    for (const options of [
      {}, { version: "1.1.0", saveVersion: "2.0.0" },
      { version: "1.1.0", contractVersion: "1.1.0" },
      { version: "1.1.0", otherVersion: "1.1.0" },
    ]) {
      let calls = 0;
      const candidate = await start({ ...options, async beforeImport() { calls += 1; } });
      try {
        assert.equal((await rehearseReplacement(current, candidate, target, checkpoint)).status, "refused");
        assert.equal(calls, 0);
      } finally { await candidate.shutdown(); }
    }
    const candidate = await start({ version: "1.1.0" });
    try {
      const wrong = { ...checkpoint, document: { ...checkpoint.document, fingerprint: "wrong" } };
      const missing = { ...checkpoint, document: { ...checkpoint.document, slices: checkpoint.document.slices.slice(1) } };
      const duplicate = { ...checkpoint, document: { ...checkpoint.document, slices: [checkpoint.document.slices[0]!, checkpoint.document.slices[0]!] } };
      for (const bad of [wrong, missing, duplicate, { ...checkpoint, ok: false }]) {
        assert.equal((await rehearseReplacement(current, candidate, target, bad)).status, "refused");
      }
      assert.equal(await count(candidate, "counter"), 0);
      await candidate.shutdown();
      assert.equal((await rehearseReplacement(current, candidate, target, checkpoint)).status, "refused");
    } finally { await candidate.shutdown(); }
  } finally { await current.shutdown(); }
});

test("import failure and incorrect round trip never match; the parent remains usable", async () => {
  const current = await start();
  try {
    await count(current, "counter", "increment");
    const checkpoint = await captureSave(current);
    for (const options of [
      { async beforeImport(n: number) { if (n === 1) throw Error("refused state"); } },
      { dropState: true },
    ]) {
      const candidate = await start({ ...options, version: "1.1.0" });
      try {
        const report = await rehearseReplacement(current, candidate, target, checkpoint);
        assert.equal(report.status, "discard-candidate", JSON.stringify(report));
        assert.equal(await count(current, "counter"), 1);
        assert.equal(await count(current, "independent"), 0);
      } finally { await candidate.shutdown(); }
    }
    assert.equal(await count(current, "counter", "increment"), 2);
  } finally { await current.shutdown(); }
});
