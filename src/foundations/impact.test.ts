import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeModuleImpact, compose, IN_PROCESS_POLICY, type ModulePackage,
} from "./index.ts";

const id = (suffix: string) => "org.example." + suffix;
function packages(): ModulePackage[] {
  function make(suffix: string, extra: Record<string, unknown> = {}, implementation?: ModulePackage["implementation"]): ModulePackage {
    return {
      manifest: { moduleId: id(suffix), name: suffix, version: "1.0.0", moduleApi: "^1.0.0", ...extra },
      implementation,
    };
  }
  function contributor(suffix: string, extra: Record<string, unknown> = {}): ModulePackage {
    return make(suffix, { connectsTo: [{ slot: "example.bus", contract: "example.bus/1" }], ...extra }, {
      register(ctx) { ctx.contribute("example.bus", { id: suffix, payload: suffix }); },
    });
  }
  return [
    make("a", { provides: [{ capability: "example.input", version: "1.0.0" }] }),
    make("b", {
      requires: [{ capability: "example.input", version: "^1.0.0" }],
      exposesSlots: [{ slotId: "example.bus", contract: "example.bus", contractVersion: "1.0.0", kind: "registry" }],
    }),
    contributor("c", { provides: [{ capability: "example.output", version: "1.0.0" }] }),
    make("d", { requires: [{ capability: "example.output", version: "^1.0.0" }] }),
    make("e", { connectsTo: [{ slot: "platform.systems", contract: "platform.system/1" }] }, {
      register(ctx) { ctx.contribute("platform.systems", { id: "other", payload: "other" }); },
    }),
    contributor("f"),
  ];
}

test("impact follows resolved consumers and reverse slot ownership without dispatch", async () => {
  const result = await compose(packages(), { policy: IN_PROCESS_POLICY });
  try {
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    const before = JSON.stringify({ trace: result.trace, dependencies: result.dependencies, contributions: result.contributions });
    const impact = analyzeModuleImpact(result, [id("c")]);
    assert.deepEqual(impact.changed, [id("c")]);
    assert.deepEqual(impact.downstream, [id("d")]);
    assert.deepEqual(impact.reviewRequired, ["b", "c", "d", "f"].map(id));
    assert.deepEqual(impact.outsideDeclaredImpact, ["a", "e"].map(id));
    assert.ok(impact.reasons.some(edge => edge.from === id("c") && edge.to === id("b") && edge.kind === "slot-owner-review"));
    assert.equal(impact.fingerprint, result.fingerprint);
    assert.deepEqual(analyzeModuleImpact(result, [id("a")]).reviewRequired, ["a", "b", "c", "d", "f"].map(id));
    assert.deepEqual(analyzeModuleImpact(result, [id("e")]).reviewRequired, [id("e")]);
    assert.deepEqual(analyzeModuleImpact(result, [id("c"), id("a"), id("c")]).changed, ["a", "c"].map(id));
    assert.throws(() => analyzeModuleImpact(result, []), /known changed module ids/);
    assert.throws(() => analyzeModuleImpact(result, ["missing.module"]), /known changed module ids/);
    assert.equal(JSON.stringify({ trace: result.trace, dependencies: result.dependencies, contributions: result.contributions }), before);
    const permuted = await compose(packages().reverse(), { policy: IN_PROCESS_POLICY });
    try {
      assert.equal(permuted.ok, true);
      assert.deepEqual(analyzeModuleImpact(permuted, [id("c")]), impact);
    } finally { await permuted.shutdown(); }
  } finally { await result.shutdown(); }
  assert.throws(() => analyzeModuleImpact(result, [id("c")]), /clean, active composition/);
});

test("impact refuses a failed composition", async () => {
  const broken = await compose(packages().filter(pkg => (pkg.manifest as { moduleId: string }).moduleId !== id("a")), { policy: IN_PROCESS_POLICY });
  try {
    assert.equal(broken.ok, false);
    assert.throws(() => analyzeModuleImpact(broken, [id("b")]), /clean, active composition/);
  } finally { await broken.shutdown(); }
});
