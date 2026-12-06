import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildReleasePackage } from "../packages/release-pipeline.ts";
import { registerStagedPackage } from "../packages/local-store.ts";
import { createConsoleServer } from "../../scripts/serve-console.ts";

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

async function stage(root: string, name: string, manifest: unknown, source: string): Promise<string> {
  const sourceDir = join(root, "source-" + name);
  const staging = join(root, "stage-" + name);
  mkdirSync(sourceDir);
  writeFileSync(join(sourceDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(sourceDir, "module.ts"), source);
  await buildReleasePackage({
    sourceDirectory: sourceDir,
    releaseDirectory: join(root, "release-" + name),
    stagingDirectory: staging,
  });
  return staging;
}

test("composition keeps an unrelated pin and restores the profile when the lock write fails", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cgp-compose-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "store");
  await registerStagedPackage(await buildShell(root), store);
  await registerStagedPackage(await stage(root, "range-1", rangeManifest("1.0.0"), rangeSource("one")), store);
  await registerStagedPackage(await stage(root, "range-2", rangeManifest("1.1.0"), rangeSource("two")), store);
  await registerStagedPackage(await stage(root, "marker", markerManifest(), markerSource()), store);
  const profilePath = join(root, "project.json");
  const lockPath = join(root, "project.cgp.lock.json");
  const server = createConsoleServer({ storeDirectory: store, profilePath, lockPath });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  t.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind a port.");

  const first = await request(address.port, "POST", "/api/project/composition", { moduleId: "org.example.range", version: "1.0.0" });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(ids(first.text), ["org.cgp.runtime-shell", "org.example.range"]);
  const marked = await request(address.port, "POST", "/api/project/composition", { moduleId: "org.example.marker", version: "1.0.0" });
  assert.equal(marked.status, 200, marked.text);
  assert.deepEqual(ids(marked.text), ["org.cgp.runtime-shell", "org.example.marker", "org.example.range"]);
  const replaced = await request(address.port, "POST", "/api/project/composition", { moduleId: "org.example.range", version: "1.1.0" });
  assert.equal(replaced.status, 200, replaced.text);
  const replacedRow = JSON.parse(replaced.text) as { modules: { moduleId: string; version: string }[] };
  assert.equal(replacedRow.modules.find((item) => item.moduleId === "org.example.range")?.version, "1.1.0");
  assert.equal(replacedRow.modules.some((item) => item.moduleId === "org.example.marker"), true);
  const before = readFileSync(profilePath, "utf8");
  const lockBytes = readFileSync(lockPath);
  rmSync(lockPath);
  mkdirSync(lockPath);
  const failed = await request(address.port, "POST", "/api/project/composition", { moduleId: "org.example.range", version: "1.0.0" });
  assert.equal(failed.status, 400, failed.text);
  assert.match(failed.text, /not a regular file/);
  assert.equal(readFileSync(profilePath, "utf8"), before);
  rmSync(lockPath, { recursive: true, force: true });
  writeFileSync(lockPath, lockBytes);
  const again = await request(address.port, "POST", "/api/project/composition", { moduleId: "org.example.marker", version: "1.0.0" });
  assert.equal(again.status, 200, again.text);
  assert.equal(existsSync(profilePath), true);
});

function ids(text: string): string[] {
  return (JSON.parse(text) as { modules: { moduleId: string }[] }).modules.map((item) => item.moduleId);
}

async function buildShell(root: string): Promise<string> {
  const staging = join(root, "shell-stage");
  await buildReleasePackage({
    sourceDirectory: join(process.cwd(), "src/modules/org.cgp.runtime-shell"),
    releaseDirectory: join(root, "shell-release"),
    stagingDirectory: staging,
  });
  return staging;
}

function rangeManifest(version: string): unknown {
  return {
    moduleId: "org.example.range",
    name: "Range",
    version,
    moduleApi: ">=1.0.0 <2.0.0",
    requires: [{ capability: "runtime.shell", version: "^1.0.0" }],
    provides: [{ capability: "cgp.scene", version: "1.0.0" }],
    connectsTo: [
      { slot: "runtime.seed", contract: "runtime.seed/1" },
      { slot: "runtime.act", contract: "runtime.act/1" },
      { slot: "runtime.status", contract: "runtime.status/1" },
    ],
    exposesSlots: [],
    permissions: [],
    author: "Example",
    license: "MIT",
  };
}

function rangeSource(mark: string): string {
  return `
export const implementation = {
  register(ctx) {
    const stage = { tick: 0 };
    ctx.keep(stage);
    ctx.contribute("runtime.seed", { id: "seed", payload() { stage.tick = 0; return {}; } });
    ctx.contribute("runtime.act", { id: "act", payload() { stage.tick += 1; return {}; } });
    ctx.contribute("runtime.status", { id: "status", payload() { return { phase: "Range", detail: "${mark}", terminal: false }; } });
  }
};
`;
}

function markerManifest(): unknown {
  return {
    moduleId: "org.example.marker",
    name: "Marker",
    version: "1.0.0",
    moduleApi: ">=1.0.0 <2.0.0",
    requires: [{ capability: "runtime.shell", version: "^1.0.0" }],
    provides: [{ capability: "cgp.marker", version: "1.0.0" }],
    connectsTo: [],
    exposesSlots: [],
    permissions: [],
    author: "Example",
    license: "MIT",
  };
}

function markerSource(): string {
  return "export const implementation = { register() {} };\n";
}
