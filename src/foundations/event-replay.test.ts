import assert from "node:assert/strict";
import test from "node:test";
import { replayLatest } from "./event-replay.ts";

test("retains replacements and zero values in an immutable observation", () => {
  const source = Uint8Array.of(1,0,0, 2,255,255, 1,0,1);
  const projection = Uint8Array.of(1, 2,255,255, 1,0,1);
  const timeline = replayLatest(source, projection);
  assert.equal(timeline.length, 3);
  assert.deepEqual(timeline[2], { index: 2, key: 1, previous: 0, value: 256 });
  assert.equal(timeline[1].value, 65535);
  assert.ok(Object.isFrozen(timeline) && timeline.every(Object.isFrozen));
  for (const bad of [[0], [1], [1,1,0,1,2,255,255], [1,2,255,255,1,0,0]])
    assert.throws(() => replayLatest(source, Uint8Array.from(bad)));
  source.fill(0);
  assert.equal(timeline[2].value, 256);
});

test("empty, maximum and invalid frame boundaries", () => {
  assert.deepEqual(replayLatest(new Uint8Array(), Uint8Array.of(1)), []);
  assert.equal(replayLatest(new Uint8Array(384), Uint8Array.of(1,0,0,0)).length, 128);
  for (const n of [1,2,383,385,387])
    assert.throws(() => replayLatest(new Uint8Array(n), Uint8Array.of(1)));
});
