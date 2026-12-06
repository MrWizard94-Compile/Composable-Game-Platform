import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeOwnedTree } from "./owned-tree.ts";

test("owned cleanup thaws a frozen snapshot and does not follow a symlink", () => {
  const parent = mkdtempSync(join(tmpdir(), "cgp-owned-"));
  const tree = join(parent, "frozen");
  const outside = join(parent, "keep.txt");
  mkdirSync(join(tree, "nested"), { recursive: true });
  writeFileSync(join(tree, "nested", "cgp-package.json"), "{}\n");
  writeFileSync(outside, "keep\n");
  symlinkSync(outside, join(tree, "linked"));
  chmodSync(join(tree, "nested", "cgp-package.json"), 0o444);
  chmodSync(join(tree, "nested"), 0o555);
  chmodSync(tree, 0o555);
  removeOwnedTree(tree);
  assert.equal(existsSync(tree), false);
  assert.equal(readFileSync(outside, "utf8"), "keep\n");
});
