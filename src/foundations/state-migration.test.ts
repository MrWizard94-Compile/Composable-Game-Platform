import assert from "node:assert/strict";
import test from "node:test";
import { freezeMigration, migrateCheckpoint } from "./state-migration.ts";
import type { SaveDocument } from "./save.ts";

const target = "org.example.target";
const other = "org.example.other";
function checkpoint(): SaveDocument {
  return {
    foundationsApi: "1.0.0", profileName: "migration fixture", fingerprint: "old",
    slices: [
      { moduleId: target, version: "1.0.0", payload: {
        count: 7, label: "active", meta: { values: [null, false, 2], nested: { x: "y" } },
      } },
      { moduleId: other, version: "3.0.0", payload: { untouched: [1, 2] } },
    ],
  };
}
function plan() {
  return {
    fromSchema: "1.0.0", toSchema: "2.0.0",
    renames: [{ from: "count", to: "total" }, { from: "label", to: "status" }],
    expectedPayload: { status: "active", meta: { nested: { x: "y" }, values: [null, false, 2] }, total: 7 },
  };
}

test("migration changes only the requested slice, preserves nested values and does not alias inputs", () => {
  const input = checkpoint();
  const before = structuredClone(input);
  const oracle = plan();
  const frozen = freezeMigration(oracle);
  oracle.renames[0]!.to = "changed";
  oracle.expectedPayload.total = -1;
  const result = migrateCheckpoint(input, target, frozen);
  assert.deepEqual(input, before);
  assert.deepEqual(result, {
    ...before, slices: [
      { moduleId: target, version: "2.0.0", payload: plan().expectedPayload },
      before.slices[1],
    ],
  });
  assert.notEqual(result.slices[1], input.slices[1]);
  assert.notEqual(result.slices[0]!.payload, frozen.expectedPayload);
  assert.deepEqual(migrateCheckpoint(input, target, plan()), result);
});

test("migration rejects schema ambiguity, nonforward versions and malformed or unsafe renames", () => {
  const p = plan();
  const invalid = [
    { ...p, toSchema: "1.0.0" },
    { ...p, toSchema: "0.9.0" },
    { ...p, toSchema: " 2.0.0" },
    { ...p, toSchema: "9007199254740993.0.0" },
    { ...p, renames: [] },
    { ...p, renames: [{ from: "count", to: "total" }, { from: "count", to: "other" }] },
    { ...p, renames: [{ from: "count", to: "total" }, { from: "label", to: "total" }] },
    { ...p, renames: [{ from: "count", to: "label" }, { from: "label", to: "total" }] },
    { ...p, renames: [{ from: "count", to: "count" }] },
    { ...p, renames: [{ from: "__proto__", to: "total" }] },
    { ...p, renames: [{ from: "count", to: "constructor" }] },
    { ...p, extra: true },
    { ...p, expectedPayload: null },
    { ...p, expectedPayload: { value: undefined } },
  ];
  for (const bad of invalid) assert.throws(() => freezeMigration(bad), Error, JSON.stringify(bad));
});

test("migration rejects wrong source identity, collisions and incorrect independent expectation", () => {
  const input = checkpoint();
  const p = plan();
  assert.throws(() => migrateCheckpoint(input, "org.example.missing", p), /source slice or schema/);
  assert.throws(() => migrateCheckpoint(input, other, p), /source slice or schema/);
  assert.throws(() => migrateCheckpoint({ ...input, slices: [...input.slices, input.slices[0]!] }, target, p), /source slice or schema/);
  assert.throws(() => migrateCheckpoint(input, target, { ...p, renames: [{ from: "unknown", to: "total" }] }), /missing or destination collision/);
  assert.throws(() => migrateCheckpoint(input, target, { ...p, renames: [{ from: "count", to: "meta" }] }), /missing or destination collision/);
  assert.throws(() => migrateCheckpoint(input, target, { ...p, expectedPayload: { total: 7 } }), /expectation differs/);
  assert.deepEqual(input, checkpoint());
});

test("migration bounds plan and checkpoint bytes", () => {
  const p = plan();
  assert.throws(() => freezeMigration({ ...p, expectedPayload: { text: "x".repeat(256 * 1024) } }), /bounded JSON/);
  const input = checkpoint();
  input.slices[1]!.payload = { text: "x".repeat(256 * 1024) };
  assert.throws(() => migrateCheckpoint(input, target, p), /bounded JSON/);
});
