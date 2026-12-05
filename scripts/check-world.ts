import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { buildConsole } from "./build-console.ts";
import { createConsoleServer } from "./serve-console.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = mkdtempSync(join(tmpdir(), "cgp-world-"));
const storeDirectory = join(temporaryRoot, "store");
const projectPath = join(temporaryRoot, "project.json");
const scenePath = join(temporaryRoot, "project.scene.json");
mkdirSync(storeDirectory);
writeFileSync(projectPath, readFileSync(join(repositoryRoot, "profiles/scene.json")));
await buildConsole();

const server = createConsoleServer({ storeDirectory, profilePath: projectPath });
await new Promise<void>((resolveListen, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolveListen());
});
const address = server.address();
if (!address || typeof address === "string") throw new Error("World check server did not bind.");

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const page = await browser.newPage();
const errors: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));

async function pixel(selector: string, x: number, y: number): Promise<number[]> {
  return page.locator(selector).evaluate((canvas, point) => {
    const node = canvas as HTMLCanvasElement;
    const data = node.getContext("2d")?.getImageData(point.x, point.y, 1, 1).data;
    return data ? [data[0], data[1], data[2]] : [];
  }, { x, y });
}

try {
  await page.goto("http://127.0.0.1:" + address.port + "/");
  await page.locator('.nav-button[data-view="world"]').click();
  await page.getByRole("heading", { name: "World" }).waitFor();
  await page.locator('[data-action="scene-add"]').click();
  await page.locator('[data-action="scene-select"][data-id="object"]').waitFor();
  assert.deepEqual(await pixel("#scene-board", 64, 64), [126, 224, 255]);
  await page.locator('[data-action="scene-undo"]').click();
  assert.equal(await page.locator('[data-action="scene-select"]').count(), 0);
  assert.deepEqual(await pixel("#scene-board", 64, 64), [16, 24, 32]);
  await page.locator('[data-action="scene-redo"]').click();
  await page.locator('[data-action="scene-body"]').click();
  await page.locator('[data-action="scene-save"]').click();
  await page.locator("#scene-note", { hasText: "Scene saved beside the project profile." }).waitFor();
  assert.equal(existsSync(scenePath), true);
  const saved = JSON.parse(readFileSync(scenePath, "utf8")) as { format?: string; entities?: unknown[] };
  assert.equal(saved.format, "cgp.scene/1");
  assert.equal(saved.entities?.length, 1);

  await page.locator('[data-action="scene-play"]').click();
  await page.locator("#lantern-phase", { hasText: "Untitled scene" }).waitFor({ timeout: 20000 });
  assert.deepEqual(await pixel("#lantern-board", 64, 64), [126, 224, 255]);
  await page.locator('[data-action="runtime-act"][data-act="step"]').click();
  await page.locator("#lantern-note", { hasText: "Tick 1" }).waitFor();
  assert.deepEqual(await pixel("#lantern-board", 64, 48), [16, 24, 32]);
  await page.locator('[data-action="poll-gamepad"]').click();
  await page.locator("#lantern-note", { hasText: "No gamepad is connected" }).waitFor();
  await page.locator('[data-action="shutdown"]').click();

  await page.reload();
  await page.locator('.nav-button[data-view="world"]').click();
  await page.locator('[data-action="scene-select"][data-id="object"]').waitFor({ timeout: 15000 });
  assert.deepEqual(await pixel("#scene-board", 64, 64), [126, 224, 255]);
  await page.locator("#scene-board").click({ position: { x: 64, y: 64 } });
  await page.locator('[data-action="scene-select"][data-id="object"][aria-current="true"]').waitFor();

  await page.locator('[data-action="scene-export"]').click();
  await page.locator("#scene-note", { hasText: "standalone player" }).waitFor({ timeout: 60000 });
  const player = join(temporaryRoot, "project.export", "player.mjs");
  assert.equal(existsSync(player), true);
  const ran = spawnSync(process.execPath, [player], { cwd: temporaryRoot, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /Tick 1/);
  assert.equal(ran.stdout.includes("apps/console"), false);

  const wavPath = join(temporaryRoot, "click.wav");
  writeFileSync(wavPath, wavClick());
  await page.locator('[data-control="scene-import"]').setInputFiles(wavPath);
  await page.locator("#scene-note", { hasText: "Imported" }).waitFor();
  await page.locator('[data-action="scene-play"]').click();
  await page.locator("#lantern-phase", { hasText: "Untitled scene" }).waitFor({ timeout: 20000 });
  await page.locator('[data-action="runtime-act"][data-act="step"]').click();
  await page.locator("#lantern-audio", { hasText: "buffer" }).waitFor();
  await page.locator('[data-action="shutdown"]').click();

  await page.locator('.nav-button[data-view="world"]').click();
  await page.waitForFunction(() => {
    const node = document.querySelector("[data-control='scene-provider']") as HTMLSelectElement | null;
    return !!node && node.value !== "";
  });
  const provider = page.locator('[data-control="scene-provider"]');
  const values = await provider.locator("option").evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value));
  const current = await provider.inputValue();
  const other = values.find((value) => value && value !== current);
  assert.equal(typeof other, "string");
  await provider.selectOption(other!);
  await page.locator('[data-action="scene-play"]').click();
  await page.locator("#lantern-phase").waitFor();
  const phase = await page.locator("#lantern-phase").innerText();
  assert.notEqual(phase, "Untitled scene");
  assert.notEqual(phase, "Refused");
  assert.notEqual(phase, "Stopped");
  await page.locator('[data-action="runtime-act"][data-act="step"]').click();
  await page.locator("#lantern-note", { hasText: "tick" }).waitFor();
  assert.deepEqual(await pixel("#lantern-board", 64, 48), [126, 224, 255]);
  await page.locator('[data-action="shutdown"]').click();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  rmSync(temporaryRoot, { recursive: true, force: true });
}

function wavClick(): Buffer {
  const samples = [0, 8000, -8000, 4000];
  const dataBytes = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24);
  buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataBytes, 40);
  samples.forEach((sample, index) => buffer.writeInt16LE(sample, 44 + index * 2));
  return buffer;
}
