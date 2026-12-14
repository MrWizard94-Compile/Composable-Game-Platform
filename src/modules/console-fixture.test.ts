import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { consoleFixture } from "./console-fixture.ts";

function freeze(root: string): string {
  const frozen = join(root, "stage");
  mkdirSync(frozen);
  const descriptor = join(frozen, "cgp-package.json");
  writeFileSync(descriptor, "{}\n");
  chmodSync(descriptor, 0o444);
  chmodSync(frozen, 0o555);
  return descriptor;
}

test("fixture closes its server before thawing and removing immutable packages", async (t) => {
  let root = "";
  let intactAtClose = false;
  const server = createServer();
  await t.test("live fixture", async (child) => {
    const fixture = consoleFixture(child, "cgp-fixture-");
    root = fixture.root;
    const descriptor = freeze(root);
    server.on("close", () => { intactAtClose = existsSync(descriptor); });
    await fixture.listen(server);
    assert.equal(server.listening, true);
  });
  assert.equal(server.listening, false);
  assert.equal(intactAtClose, true);
  assert.equal(existsSync(root), false);
});

test("fixture removes immutable staging even if setup never starts a server", async (t) => {
  let root = "";
  await t.test("partial setup", (child) => {
    const fixture = consoleFixture(child, "cgp-fixture-partial-");
    root = fixture.root;
    freeze(root);
  });
  assert.equal(existsSync(root), false);
});
