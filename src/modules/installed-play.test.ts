import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { IN_PROCESS_POLICY } from "../foundations/backend.ts";
import { callService } from "../foundations/dispatch.ts";
import { compose, type ModuleImplementation } from "../foundations/host.ts";
import { buildReleasePackage } from "../packages/release-pipeline.ts";
import { registerStagedPackage } from "../packages/local-store.ts";
import { createProjectLock, resolveProjectLock } from "../packages/project-lock.ts";
import { createConsoleServer } from "../../scripts/serve-console.ts";
import { CATALOG, moduleIdOf, packagesFor } from "./registry.ts";
import { discoverInstalledProviders, manifestDiscoveryRecord, readAuthoringDocument } from "./installed-providers.ts";
import { emptyScene } from "./scene.ts";

function makeWritable(directory: string): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) makeWritable(path);
    try { chmodSync(path, entry.isDirectory() ? 0o755 : 0o644); } catch { /* a raced cleanup */ }
  }
  try { chmodSync(directory, 0o755); } catch { /* a raced cleanup */ }
}

function sourceFor(version: string, mark: string): { manifest: string; module: string; authoring: string } {
  return {
    manifest: JSON.stringify({
      moduleId: "org.example.range",
      name: "Range",
      description: "Separately authored scene provider. Not part of the CGP catalog.",
      version,
      moduleApi: ">=1.0.0 <2.0.0",
      requires: [{ capability: "runtime.shell", version: "^1.0.0" }],
      provides: [{ capability: "cgp.scene", version: "1.0.0" }],
      connectsTo: [
        { slot: "runtime.seed", contract: "runtime.seed/1" },
        { slot: "runtime.act", contract: "runtime.act/1" },
        { slot: "runtime.status", contract: "runtime.status/1" },
      ],
      author: "Example",
      license: "MIT",
    }, null, 2) + "\n",
    authoring: JSON.stringify({
      format: "cgp.authoring/1",
      capability: "cgp.scene",
      version: "1.0.0",
      components: [{ type: "range", label: "Range", fields: [{ key: "speed", label: "Speed", kind: "number", min: 0, max: 32 }] }],
    }, null, 2) + "\n",
    module: `
import { appendFileSync } from "node:fs";
const trace = process.env.CGP_IMPORT_TRACE;
if (typeof trace === "string" && trace.length > 0) appendFileSync(trace, "imported\\n");
export const implementation = {
  register(ctx) {
    const stage = { tick: 0, failed: false, x: 0 };
    ctx.keep(stage);
    ctx.contribute("runtime.seed", { id: "seed", payload() { stage.tick = 0; stage.failed = false; stage.x = 0; return {}; } });
    ctx.contribute("runtime.act", { id: "act", payload(input) {
      const action = input && typeof input === "object" && "action" in input ? input.action : "";
      if (action === "step") stage.tick += 1;
      else if (action === "east") { stage.x += 8; stage.tick += 1; }
      else if (action === "fail") { stage.failed = true; stage.tick += 1; }
      else throw new Error("unknown");
      return {};
    } });
    ctx.contribute("runtime.status", { id: "status", payload() {
      const outcome = stage.failed ? " Fail" : stage.x >= 8 ? " Win" : "";
      return { phase: "Range", detail: "Tick " + stage.tick + outcome + " ${mark}", terminal: false };
    } });
  }
};
`,
  };
}

async function stagePackage(root: string, version: string, mark: string): Promise<string> {
  const source = join(root, "source-" + version);
  mkdirSync(source);
  const files = sourceFor(version, mark);
  writeFileSync(join(source, "manifest.json"), files.manifest);
  writeFileSync(join(source, "module.ts"), files.module);
  writeFileSync(join(source, "authoring.json"), files.authoring);
  const staging = join(root, "stage-" + version);
  await buildReleasePackage({
    sourceDirectory: source,
    releaseDirectory: join(root, "release-" + version),
    stagingDirectory: staging,
    include: ["authoring.json"],
  });
  return staging;
}

async function stageShell(root: string): Promise<string> {
  const staging = join(root, "shell-stage");
  await buildReleasePackage({
    sourceDirectory: join(process.cwd(), "src/modules/org.cgp.runtime-shell"),
    releaseDirectory: join(root, "shell-release"),
    stagingDirectory: staging,
  });
  return staging;
}

function request(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolveRequest, rejectRequest) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = httpRequest({
      hostname: "127.0.0.1",
      port,
      method,
      path,
      headers: {
        host: "127.0.0.1:" + String(port),
        origin: "http://127.0.0.1:" + String(port),
        ...(payload ? { "content-type": "application/json", "content-length": String(payload.byteLength) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => resolveRequest({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", rejectRequest);
    if (payload) req.end(payload);
    else req.end();
  });
}

test("an installed provider is discovered from its manifest, locked, replaced, and only then executed", async (t) => {
  assert.equal(CATALOG.some((item) => moduleIdOf(item.manifest) === "org.example.range"), false);
  assert.equal(packagesFor(["org.example.range"]).length, 0);
  const root = mkdtempSync(join(tmpdir(), "cgp-installed-"));
  const trace = join(root, "trace.txt");
  process.env.CGP_IMPORT_TRACE = trace;
  t.after(() => {
    delete process.env.CGP_IMPORT_TRACE;
    makeWritable(root);
    rmSync(root, { recursive: true, force: true });
  });
  const store = join(root, "store");
  const firstStage = await stagePackage(root, "1.0.0", "one");
  const first = await registerStagedPackage(firstStage, store);
  const manifest = JSON.parse(readFileSync(join(first.objectDirectory, "manifest.json"), "utf8")) as { moduleId: string; version: string; provides: { capability: string; version: string }[] };
  const authoring = JSON.parse(readFileSync(join(first.objectDirectory, "authoring.json"), "utf8")) as unknown;
  const record = manifestDiscoveryRecord(manifest);
  assert.ok(record);
  assert.equal(readAuthoringDocument(authoring)?.components[0]?.type, "range");
  const choices = discoverInstalledProviders([record!.manifest], "cgp.scene", "^1.0.0");
  assert.equal(choices.length, 1);
  assert.equal(choices[0]?.moduleId, "org.example.range");
  assert.equal(existsSync(trace), false);

  const profile = {
    profileId: "org.example.range-project",
    name: "Range project",
    modules: [{ moduleId: "org.example.range", version: "1.0.0" }],
  };
  const lock = await createProjectLock(store, profile);
  const resolved = await resolveProjectLock(store, profile, lock);
  assert.equal(resolved.modules[0]?.entry.packageTreeDigest, first.entry.packageTreeDigest);
  assert.equal(existsSync(trace), false);
  const shellStage = await stageShell(root);
  const shell = await registerStagedPackage(shellStage, store);
  assert.equal(existsSync(trace), false);

  const profilePath = join(root, "project.json");
  const lockPath = join(root, "project.cgp.lock.json");
  writeFileSync(profilePath, JSON.stringify(profile, null, 2) + "\n");
  writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
  const server = createConsoleServer({ storeDirectory: store, profilePath, lockPath });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  t.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind a port.");
  const listed = JSON.parse((await request(address.port, "GET", "/api/providers")).text) as { providers: { moduleId: string; version: string; surface?: { components?: { type?: string }[] } }[] };
  assert.equal(listed.providers.some((item) => item.moduleId === "org.example.range" && item.version === "1.0.0" && item.surface?.components?.[0]?.type === "range"), true);
  const refusedSession = await request(address.port, "POST", "/api/providers/session", {
    moduleId: "org.example.range",
    version: "1.0.0",
    platformModules: [{ moduleId: "org.cgp.runtime-shell", version: "1.0.0" }],
  });
  assert.equal(refusedSession.status, 409);
  assert.match(refusedSession.text, /not a project composition/);
  const shellLess = await request(address.port, "POST", "/api/project/export", {
    name: "Range",
    scene: emptyScene("Range"),
    fromLock: true,
    actions: ["east"],
  });
  assert.equal(shellLess.status, 400);
  assert.match(shellLess.text, /runtime\.shell/);
  assert.equal(existsSync(trace), false);
  const composed = JSON.parse((await request(address.port, "POST", "/api/project/composition", {
    moduleId: "org.example.range",
    version: "1.0.0",
  })).text) as { ok?: boolean; modules: { moduleId: string; version: string }[] };
  assert.equal(composed.ok, true);
  assert.deepEqual(composed.modules.map((item) => item.moduleId), ["org.cgp.runtime-shell", "org.example.range"]);
  assert.equal(existsSync(trace), false);
  const opened = JSON.parse((await request(address.port, "POST", "/api/project/session", {})).text) as {
    ok?: boolean; sessionId: string; trust: string; modules: { moduleId: string }[];
  };
  assert.equal(opened.ok, true);
  assert.equal(opened.trust, "pending");
  assert.deepEqual(opened.modules.map((item) => item.moduleId), ["org.cgp.runtime-shell", "org.example.range"]);
  const early = await request(address.port, "GET", "/api/project/session/artifact?session=" + opened.sessionId + "&module=org.example.range");
  assert.equal(early.status, 403);
  const authorized = await request(address.port, "POST", "/api/project/session/authorize", { sessionId: opened.sessionId, trust: "trusted-development" });
  assert.equal(authorized.status, 200);
  const artifact = await request(address.port, "GET", "/api/project/session/artifact?session=" + opened.sessionId + "&module=org.example.range");
  assert.equal(artifact.status, 200);
  assert.equal(existsSync(trace), false);
  assert.match(artifact.text, /implementation/);
  assert.match(artifact.text, /one/);
  const shellArtifact = await request(address.port, "GET", "/api/project/session/artifact?session=" + opened.sessionId + "&module=org.cgp.runtime-shell");
  assert.equal(shellArtifact.status, 200);
  assert.match(shellArtifact.text, /implementation/);
  const released = await request(address.port, "POST", "/api/project/session/release", { sessionId: opened.sessionId });
  assert.equal(JSON.parse(released.text).released, true);
  const exported = await request(address.port, "POST", "/api/project/export", {
    name: "Range",
    scene: emptyScene("Range"),
    fromLock: true,
    actions: ["step", "east"],
  });
  assert.equal(exported.status, 200, exported.text);
  const exportDir = join(root, "project.export");
  const exportSpec = JSON.parse(readFileSync(join(exportDir, "cgp-export.json"), "utf8")) as { modules: { moduleId: string; file?: string; role?: string }[] };
  assert.equal(exportSpec.modules.every((item) => typeof item.file === "string" && item.role === undefined), true);
  assert.equal(existsSync(join(exportDir, "cgp.lock.json")), true);
  assert.equal(existsSync(join(exportDir, "org.cgp.runtime-shell.manifest.json")), true);
  assert.equal(existsSync(join(exportDir, "packages/org.example.range/authoring.json")), true);
  assert.match(readFileSync(join(exportDir, "packages/org.example.range/authoring.json"), "utf8"), /"type": "range"/);
  const played = spawnSync(process.execPath, [join(exportDir, "player.mjs")], { encoding: "utf8" });
  assert.equal(played.status, 0, played.stderr);
  assert.match(played.stdout, /Win/);
  assert.match(played.stdout, /one/);
  assert.match(readFileSync(trace, "utf8"), /imported/);

  const secondStage = await stagePackage(root, "1.1.0", "two");
  const second = await registerStagedPackage(secondStage, store);
  const both = JSON.parse((await request(address.port, "GET", "/api/providers")).text) as { providers: { moduleId: string; moduleVersion?: string; profileId: string }[] };
  const rangeRows = both.providers.filter((item) => item.moduleId === "org.example.range");
  assert.deepEqual(rangeRows.map((item) => item.moduleVersion).sort(), ["1.0.0", "1.1.0"]);
  assert.equal(new Set(rangeRows.map((item) => item.profileId)).size, 2);
  const replacement = {
    ...profile,
    modules: [{ moduleId: "org.example.range", version: "1.1.0" }],
  };
  await assert.rejects(resolveProjectLock(store, replacement, lock), /lock|profile|version|digest|mismatch|does not/i);
  const nextLock = await createProjectLock(store, replacement);
  const next = await resolveProjectLock(store, replacement, nextLock);
  assert.equal(next.modules[0]?.entry.packageTreeDigest, second.entry.packageTreeDigest);
  assert.notEqual(next.modules[0]?.entry.packageTreeDigest, first.entry.packageTreeDigest);
  const secondManifest = JSON.parse(readFileSync(join(second.objectDirectory, "manifest.json"), "utf8")) as { moduleId: string; version: string };
  assert.equal(secondManifest.version, "1.1.0");
  const replaced = await import(pathToFileURL(join(second.objectDirectory, "module.mjs")).href) as { implementation?: ModuleImplementation };
  const shellManifest = JSON.parse(readFileSync(join(shell.objectDirectory, "manifest.json"), "utf8")) as { moduleId: string; version: string };
  const shellModule = await import(pathToFileURL(join(shell.objectDirectory, "module.mjs")).href) as { implementation?: ModuleImplementation };
  const again = await compose([
    { manifest: shellManifest, implementation: shellModule.implementation! },
    { manifest: secondManifest, implementation: replaced.implementation! },
  ], { policy: IN_PROCESS_POLICY, profileName: "Range" });
  try {
    assert.equal((await callService(again, "runtime.seed", {})).ok, true);
    assert.equal((await callService(again, "runtime.act", { action: "step" })).ok, true);
    const status = await callService(again, "runtime.status", {});
    assert.match(JSON.stringify(status.output), /two/);
    assert.doesNotMatch(JSON.stringify(status.output), /one/);
  } finally {
    await again.shutdown();
  }
});
