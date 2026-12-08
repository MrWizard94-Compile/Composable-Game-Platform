import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SLOT_KINDS } from "../src/foundations/slots.ts";
import { computePackageTreeDigest } from "../src/packages/package-format.ts";
import { computeProjectProfileDigest } from "../src/packages/project-lock.ts";
import type { CompositionProfile } from "../src/foundations/profile.ts";

const PINNED_AETHER_SHA = "90d18661502efc3ab3947314e0fb1a164b4c93a1";
const cgpRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function resolveAetherRoot(): string {
  const argIdx = process.argv.indexOf("--aether-root");
  if (argIdx >= 0 && process.argv[argIdx + 1]) {
    return resolve(process.argv[argIdx + 1]);
  }
  if (process.env.AETHER_CHECKOUT) {
    return resolve(process.env.AETHER_CHECKOUT);
  }
  const sibling = resolve(cgpRoot, "..", "Aether");
  if (existsSync(sibling)) {
    return sibling;
  }
  throw new Error("Could not locate Aether checkout; pass --aether-root or set AETHER_CHECKOUT");
}

const aetherRoot = resolveAetherRoot();
const pyCmd = process.platform === "win32" ? "python" : "python3";

const probeScript = `
import json, sys
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]) / "tools" / "stage0"))
from cgp_host import CgpAetherRuntime, CgpHostError
from cgp_player import run_headless
from vision_demo import run_vision_demo

rt = CgpAetherRuntime()
profiles = json.loads(sys.argv[2])
digests = {k: rt.compute_profile_digest(v) for k, v in profiles.items()}
vision = run_vision_demo()

tricky_payload = "line1\\nschema=save.v0\\npayload=fake"
tricky_save = rt.migrate_save_v1_to_v2("org.cgp.play-court", tricky_payload)
inj_refused = False
try:
    rt.migrate_save_v1_to_v2("org.cgp.play-court\\nschema=save.v0", "abc")
except CgpHostError:
    inj_refused = True
dup_direct = rt.base.call_text(
    "cgp-foundations.project.json",
    "dispatch_foundations",
    "OP=migrate_save\\nschema=save.v1\\nschema=save.v1\\nmoduleId=org.cgp.x\\ncontent_len=3\\nabc",
)

tree_a = rt.hash_and_verify_package_tree([("a.txt", "a\\nb")])
tree_b = rt.hash_and_verify_package_tree([("a.txt", "ab\\n")])
tree_bin = rt.hash_and_verify_package_tree([
    ("assets/chart.json", "line1\\r\\nline2\\n"),
    ("module.wasm", bytes([0x00, 0x61, 0x73, 0x6D, 0x0D, 0x0A, 0xFF])),
])
coll_refused = False
try:
    rt.hash_and_verify_package_tree([("Assets/a.txt", "1"), ("assets/b.txt", "2")])
except CgpHostError:
    coll_refused = True

print(json.dumps({
    "digests": digests,
    "vision": vision,
    "tricky_save": tricky_save,
    "inj_refused": inj_refused,
    "dup_direct": dup_direct,
    "tree_a": tree_a,
    "tree_b": tree_b,
    "tree_bin": tree_bin,
    "coll_refused": coll_refused,
}))
`;

const profilesToCheck: Record<string, CompositionProfile> = {};
for (const name of ["drill.json", "lantern.json", "moor.json", "scene.json"]) {
  profilesToCheck[name] = JSON.parse(readFileSync(join(cgpRoot, "profiles", name), "utf8")) as CompositionProfile;
}

const stdout = execFileSync(
  pyCmd,
  ["-B", "-c", probeScript, aetherRoot, JSON.stringify(profilesToCheck)],
  { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
);
const result = JSON.parse(stdout) as {
  digests: Record<string, string>;
  tricky_save: { schema: string; content_len: string; payload: string };
  inj_refused: boolean;
  dup_direct: string;
  tree_a: string;
  tree_b: string;
  tree_bin: string;
  coll_refused: boolean;
  vision: {
    cgp_swept_aabb: { hit_solid: string; x: string };
    cgp_save_migration: { schema: string; migrated_from: string; content_len: string };
    cgp_guest_activation: { status: string; result: number };
    games: Record<string, Record<string, string>>;
  };
};

for (const [name, profile] of Object.entries(profilesToCheck)) {
  const tsDigest = computeProjectProfileDigest(profile);
  const aeDigest = result.digests[name];
  assert.equal(aeDigest, tsDigest, `Profile digest mismatch for ${name}: Aether=${aeDigest} vs TS=${tsDigest}`);
}

assert.equal(SLOT_KINDS.length, 6);
assert.equal(result.vision.cgp_swept_aabb.hit_solid, "1");
assert.equal(result.vision.cgp_swept_aabb.x, "10");
assert.equal(result.vision.cgp_save_migration.schema, "save.v2");
assert.equal(result.vision.cgp_save_migration.content_len, "12");
assert.equal(result.tricky_save.schema, "save.v2");
assert.equal(result.tricky_save.payload, "line1\nschema=save.v0\npayload=fake");
assert.equal(result.inj_refused, true);
assert.equal(result.dup_direct, "ERR:save.duplicate_header_field");
assert.equal(result.vision.cgp_guest_activation.status, "ACTIVE");
const tsTreeA = computePackageTreeDigest([{ path: "a.txt", bytes: Buffer.from("a\nb", "utf8") }]);
const tsTreeB = computePackageTreeDigest([{ path: "a.txt", bytes: Buffer.from("ab\n", "utf8") }]);
const tsTreeBin = computePackageTreeDigest([
  { path: "assets/chart.json", bytes: Buffer.from("line1\r\nline2\n", "utf8") },
  { path: "module.wasm", bytes: Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x0d, 0x0a, 0xff]) },
]);
assert.notEqual(tsTreeA, tsTreeB);
assert.equal(result.tree_a, tsTreeA);
assert.equal(result.tree_b, tsTreeB);
assert.equal(result.tree_bin, tsTreeBin);
assert.equal(result.coll_refused, true);
assert.equal(result.vision.games.drill.PHASE, "win");
assert.equal(result.vision.games.lantern.PHASE, "win");
assert.equal(result.vision.games.moor.PHASE, "berthed");
assert.equal(result.vision.games.relay.TICK, "4");

console.log(
  JSON.stringify(
    {
      schema: "cgp.aether-bridge/v1",
      pinned_aether_sha: PINNED_AETHER_SHA,
      digests_verified: Object.keys(profilesToCheck).length,
      package_tree_verified: true,
      games_verified: ["drill", "lantern", "moor", "relay"],
    },
    null,
    2,
  ),
);
