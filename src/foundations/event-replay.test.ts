import assert from "node:assert/strict";
import test from "node:test";
import { replayLatest, replayLive, replayOrdered } from "./event-replay.ts";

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

test("live mode rejects resurrection and separates deletion from zero", () => {
  const deleted = Uint8Array.of(5,0,0, 5,255,255);
  const log = replayLive(deleted, Uint8Array.of(2));
  assert.equal(log[1].previous, 0);
  assert.throws(() => replayLive(deleted, Uint8Array.of(2,5,0,0)));
  assert.throws(() => replayLive(deleted, Uint8Array.of(1,5,255,255)));
  assert.equal(replayLatest(deleted, Uint8Array.of(1,5,255,255))[1].value, 65535);
  const next = replayLive(Uint8Array.of(...deleted, 5,255,255, 5,0,0), Uint8Array.of(2,5,0,0));
  assert.equal(next[2].previous, null);
  assert.equal(next[3].previous, null);
});

test("ordered playback rejects lost and overwritten history even with the same terminal", () => {
  const packet = Uint8Array.of(2, 1,5,255,255, 0,5,1,0);
  const history = Uint8Array.of(3, 5,1,0, 5,255,255);
  const terminal = Uint8Array.of(2);
  assert.equal(replayOrdered(packet, history, terminal)[1].previous, 1);
  assert.throws(() => replayOrdered(packet.slice(0,-1), history, terminal));
  for (const ordinal of [1,2]) {
    const bad = packet.slice();
    bad[5] = ordinal;
    assert.throws(() => replayOrdered(bad, history, terminal));
  }
  history[2] = 0;
  assert.throws(() => replayOrdered(packet, history, terminal), /History mismatch/);
  assert.equal(replayOrdered(Uint8Array.of(0), Uint8Array.of(3), terminal).length, 0);
});
