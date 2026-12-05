import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { buildReleasePackage } from "../src/packages/release-pipeline.ts";
import { planDrillWin } from "../src/modules/drill-rules.ts";
import { buildConsole } from "./build-console.ts";
import { createConsoleServer } from "./serve-console.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = mkdtempSync(join(tmpdir(), "cgp-studio-"));
const storeDirectory = join(temporaryRoot, "store");
const stagingDirectory = join(temporaryRoot, "staging");
const profilePath = join(temporaryRoot, "project.json");
const lockPath = join(temporaryRoot, "project.cgp.lock.json");
mkdirSync(stagingDirectory);

const PACKAGES: Array<{ id: string; runtime?: "wasm-core" }> = [
  { id: "org.cgp.runtime-shell" },
  { id: "org.cgp.sim-core" },
  { id: "org.cgp.sim-ledger" },
  { id: "org.cgp.sim-bound", runtime: "wasm-core" },
  { id: "org.cgp.sim-witness" },
  { id: "org.cgp.play-core" },
  { id: "org.cgp.play-court" },
  { id: "org.cgp.play-patrol" },
  { id: "org.cgp.play-tone" },
  { id: "org.cgp.play-runtime" },
  { id: "org.cgp.play-still" },
  { id: "org.cgp.drill-core" },
  { id: "org.cgp.drill-move" },
  { id: "org.cgp.drill-runtime" },
  { id: "org.cgp.present-tone" },
  { id: "org.cgp.moor-line" },
  { id: "org.cgp.init-fault" },
];
const LANTERN = [
  "org.cgp.runtime-shell", "org.cgp.sim-core", "org.cgp.sim-ledger", "org.cgp.sim-bound", "org.cgp.sim-witness",
  "org.cgp.play-core", "org.cgp.play-court", "org.cgp.play-patrol", "org.cgp.play-runtime", "org.cgp.play-tone",
];
const DRILL = [
  "org.cgp.runtime-shell", "org.cgp.sim-core", "org.cgp.sim-ledger", "org.cgp.sim-bound", "org.cgp.sim-witness",
  "org.cgp.drill-core", "org.cgp.drill-move", "org.cgp.drill-runtime", "org.cgp.present-tone",
];
const MOOR = ["org.cgp.runtime-shell", "org.cgp.moor-line"];
let probedUnauthorized = false;
async function expectReleasedRefusal(page: Page, note: string): Promise<void> {
  await page.locator("#lantern-phase", { hasText: "Refused" }).waitFor({ timeout: 20000 });
  await page.locator("#lantern-note", { hasText: note }).waitFor();
  const stop = page.locator('[data-action="shutdown"]');
  assert.equal(await stop.isEnabled(), false, "Stop stays disabled when the refusal already released the composition and session");
  assert.equal(await page.locator("#runtime-state").getAttribute("data-state"), "refused");
  const held = await page.evaluate(async () => {
    const response = await fetch("/api/project/leases");
    return response.json() as Promise<{ leases: unknown[]; sessions: unknown[] }>;
  });
  assert.equal(held.leases.length, 0, "refused launch left a composition lease");
  assert.equal(held.sessions.length, 0, "refused launch left a stored session");
  assert.equal(await page.locator('[data-action="runtime-act"]:enabled').count(), 0);
}
async function openStored(page: Page): Promise<void> {
  await page.locator('[data-action="launch-stored"]').click();
  const authorize = page.locator('[data-action="authorize-stored"]');
  const refused = page.locator("#lantern-phase", { hasText: "Refused" });
  const winner = await Promise.race([
    authorize.waitFor({ state: "visible", timeout: 30000 }).then(() => "authorize" as const),
    refused.waitFor({ state: "visible", timeout: 30000 }).then(() => "refused" as const),
  ]);
  if (winner === "refused") return;
  if (!probedUnauthorized) {
    await page.locator("#trust-copy", { hasText: "not a sandbox" }).waitFor();
    const session = await authorize.getAttribute("data-session");
    const status = await page.evaluate(async (id) => {
      const response = await fetch("/api/project/session/artifact?session=" + encodeURIComponent(id ?? "") + "&module=" + encodeURIComponent("org.cgp.play-core"));
      return response.status;
    }, session);
    assert.equal(status, 403, "artifact bytes before trusted-development authorization");
    const blocked = await page.evaluate(async (id) => {
      const response = await fetch("/api/project/session/resource?session=" + encodeURIComponent(id ?? "") + "&module=" + encodeURIComponent("org.cgp.play-core") + "&path=" + encodeURIComponent("../secret"));
      return response.status;
    }, session);
    assert.equal(blocked, 400);
    probedUnauthorized = true;
  }
  await authorize.click();
}

function makeWritable(directory: string): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) makeWritable(path);
    try { chmodSync(path, entry.isDirectory() ? 0o755 : 0o644); } catch { /* already writable */ }
  }
  try { chmodSync(directory, 0o755); } catch { /* already writable */ }
}

async function tones(page: Page): Promise<number[]> {
  return page.evaluate(() => (window as unknown as { __cgpTones: number[] }).__cgpTones.slice());
}
async function pixel(page: Page, x: number, y: number): Promise<[number, number, number]> {
  return page.evaluate(([sx, sy]) => {
    const canvas = document.querySelector<HTMLCanvasElement>("#lantern-board");
    const context = canvas?.getContext("2d");
    if (!context) return [0, 0, 0];
    const data = context.getImageData(sx, sy, 1, 1).data;
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0];
  }, [x, y] as [number, number]);
}
async function postProfile(page: Page, profile: unknown): Promise<void> {
  await page.evaluate(async (body) => {
    const response = await fetch("/api/project/profile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: body }),
    });
    const payload = await response.json() as { ok?: boolean; error?: string };
    if (!response.ok || payload.ok === false) throw new Error(payload.error ?? "profile write failed");
  }, profile);
}

const server = createConsoleServer({ storeDirectory, stagingDirectory, profilePath, lockPath });
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
try {
  for (const item of PACKAGES) {
    await buildReleasePackage({
      sourceDirectory: join(repositoryRoot, "src/modules", item.id),
      releaseDirectory: join(temporaryRoot, "releases", item.id),
      stagingDirectory: join(stagingDirectory, item.id),
      runtime: item.runtime,
    });
  }
  mkdirSync(join(stagingDirectory, "broken-pack"));
  writeFileSync(join(stagingDirectory, "broken-pack", "manifest.json"), "{");
  await buildConsole();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Studio console server did not bind a TCP port.");
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.addInitScript(() => {
    const heard: number[] = [];
    (window as unknown as { __cgpTones: number[] }).__cgpTones = heard;
    const original = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function () {
      const oscillator = original.call(this);
      const start = oscillator.start.bind(oscillator);
      oscillator.start = (...args: Parameters<OscillatorNode["start"]>) => {
        heard.push(oscillator.frequency.value);
        return start(...args);
      };
      return oscillator;
    };
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("http://127.0.0.1:" + address.port + "/");
  await page.locator("#runtime-state[data-state='active']").waitFor({ timeout: 20000 });
  await page.locator('.nav-button[data-view="store"]').click();
  await page.getByText("Invalid staging package").waitFor();
  for (const item of PACKAGES) {
    await page.locator('[data-action="register-staged"][data-name="' + item.id + '"]').click();
    await page.locator(".api-notice", { hasText: item.id }).waitFor({ timeout: 20000 });
  }
  await page.locator('.nav-button[data-view="project"]').click();
  await page.locator("#profile-name").fill("Lantern Studio");
  await page.locator("#profile-description").fill("Stored lantern and drill");
  for (const id of LANTERN) {
    await page.locator('[data-action="add-module"][data-module="' + id + '"]').click();
  }
  await page.locator('[data-action="save-profile"]').click();
  await page.locator(".api-notice", { hasText: "Saved profile" }).waitFor();
  const downloadPromise = page.waitForEvent("download");
  await page.locator('[data-action="export-profile"]').click();
  const downloaded = await downloadPromise;
  assert.equal(downloaded.suggestedFilename(), "project.json");
  await page.locator('[data-action="create-lock"]').click();
  await page.locator(".api-notice", { hasText: "Created lockfile" }).waitFor({ timeout: 20000 });
  await page.locator('[data-action="resolve-lock"]').click();
  await page.locator(".api-notice", { hasText: "Project lock verified" }).waitFor({ timeout: 20000 });
  await page.screenshot({ path: join(temporaryRoot, "studio-project.png"), fullPage: true });
  const started = Date.now();
  await openStored(page);
  try {
    await page.locator("#lantern-phase", { hasText: "Playing" }).waitFor({ timeout: 30000 });
  } catch (error) {
    console.log("PHASE", await page.locator("#lantern-phase").innerText().catch(() => "missing"));
    console.log("NOTE", await page.locator("#lantern-note").innerText().catch(() => "missing"));
    console.log("SOURCE", await page.locator("#play-source").innerText().catch(() => "missing"));
    console.log("PAGE", errors);
    throw error;
  }
  await page.locator("#play-source", { hasText: "stored project" }).waitFor();
  console.log("STUDIO_LAUNCH_MS " + (Date.now() - started));
  await page.locator("#lantern-tick", { hasText: "Tick 0" }).waitFor();
  const before = (await tones(page)).length;
  await page.locator('[data-action="runtime-act"][data-act="east"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 1" }).waitFor({ timeout: 10000 });
  await page.locator("#lantern-audio", { hasText: "440 Hz" }).waitFor();
  assert.deepEqual((await tones(page)).slice(before), [440]);
  await page.locator('[data-action="lantern-save"]').click();
  await page.locator("#lantern-note", { hasText: "beside the project profile" }).waitFor();
  await page.reload();
  await page.locator("#runtime-state[data-state='active']").waitFor({ timeout: 20000 });
  await page.locator('.nav-button[data-view="project"]').click();
  await openStored(page);
  await page.locator("#lantern-phase", { hasText: "Playing" }).waitFor({ timeout: 30000 });
  await page.locator("#lantern-tick", { hasText: "Tick 0" }).waitFor();
  await page.locator('[data-action="lantern-restore"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 1" }).waitFor({ timeout: 10000 });
  await page.locator('[data-action="shutdown"]').click();
  await page.locator("#lantern-phase", { hasText: "Stopped" }).waitFor();
  const leases = await page.evaluate(async () => {
    const response = await fetch("/api/project/leases");
    return response.json() as Promise<{ leases: unknown[] }>;
  });
  assert.equal(leases.leases.length, 0);

  await page.locator('.nav-button[data-view="project"]').click();
  await page.locator('[data-action="remove-module"][data-module="org.cgp.play-patrol"]').click();
  await page.locator('[data-action="add-module"][data-module="org.cgp.play-still"]').click();
  await page.locator('[data-action="save-profile"]').click();
  await page.locator(".api-notice", { hasText: "Saved profile" }).waitFor();
  await openStored(page);
  await page.locator("#lantern-phase", { hasText: "Refused" }).waitFor({ timeout: 20000 });
  await page.locator('.nav-button[data-view="project"]').click();
  await page.locator('[data-action="update-lock"]').click();
  await page.locator(".api-notice", { hasText: "Updated lockfile" }).waitFor({ timeout: 20000 });
  await openStored(page);
  await page.locator("#lantern-phase", { hasText: "Playing" }).waitFor({ timeout: 30000 });
  const warden = await pixel(page, 330, 330);
  assert.deepEqual(warden, [212, 93, 93]);
  await page.locator('[data-action="runtime-act"][data-act="east"]').click();
  await page.locator("#lantern-tick", { hasText: "Tick 1" }).waitFor();
  assert.deepEqual(await pixel(page, 330, 330), [212, 93, 93], "replaced patrol with a still warden");
  await page.locator('[data-action="shutdown"]').click();
  await page.locator("#lantern-phase", { hasText: "Stopped" }).waitFor();

  await page.locator('.nav-button[data-view="project"]').click();
  await page.locator('[data-action="add-module"][data-module="org.cgp.play-patrol"]').click();
  await page.locator('[data-action="save-profile"]').click();
  await page.locator(".api-notice", { hasText: "Saved profile" }).waitFor();
  await page.locator('[data-action="update-lock"]').click();
  await page.locator(".api-notice", { hasText: "Updated lockfile" }).waitFor({ timeout: 20000 });
  await openStored(page);
  await expectReleasedRefusal(page, "play.motion");

  const missingPath = join(temporaryRoot, "missing.json");
  writeFileSync(missingPath, JSON.stringify({
    profileId: "org.cgp.studio-project",
    name: "Lantern Studio",
    description: "Stored lantern and drill",
    modules: [{ moduleId: "org.cgp.missing-core", version: "1.0.0" }],
  }));
  await Promise.all([
    page.waitForResponse((response) => response.url().includes("/api/project") && response.request().method() === "GET"),
    page.locator('.nav-button[data-view="project"]').click(),
  ]);
  const importer = page.locator("#import-profile");
  await importer.setInputFiles(missingPath);
  await importer.evaluate((input) => input.dispatchEvent(new Event("change", { bubbles: true })));
  try {
    await page.locator(".api-notice", { hasText: "Imported" }).waitFor({ timeout: 10000 });
  } catch (error) {
    console.log("NOTICE", await page.locator(".api-notice").allInnerTexts().catch(() => []));
    console.log("BODY", (await page.locator("body").innerText()).slice(0, 1500));
    throw error;
  }
  await page.locator('[data-action="update-lock"]').click();
  await page.locator(".api-notice", { hasText: "org.cgp.missing-core" }).waitFor({ timeout: 20000 });

  await postProfile(page, {
    profileId: "org.cgp.studio-project",
    name: "Lantern Studio",
    description: "Stored lantern and drill",
    modules: [{ moduleId: "org.cgp.play-core", version: "9.9.9" }],
  });
  await page.locator('[data-action="refresh-project"]').click();
  await page.locator('[data-action="update-lock"]').click();
  await page.locator(".api-notice", { hasText: "9.9.9" }).waitFor({ timeout: 20000 });

  await postProfile(page, {
    profileId: "org.cgp.studio-project",
    name: "Init Fault",
    description: "Stored runtime failure",
    modules: [{ moduleId: "org.cgp.init-fault", version: "1.0.0" }],
  });
  await page.locator('[data-action="refresh-project"]').click();
  await page.locator('[data-action="update-lock"]').click();
  await page.locator(".api-notice", { hasText: "Updated lockfile" }).waitFor({ timeout: 20000 });
  await openStored(page);
  await expectReleasedRefusal(page, "init-fault refused to start");

  await postProfile(page, {
    profileId: "org.cgp.studio-project",
    name: "Gate Drill",
    description: "Stored drill scenario",
    modules: DRILL.map((moduleId) => ({ moduleId, version: "1.0.0" })),
  });
  await page.locator('.nav-button[data-view="project"]').click();
  await page.locator('[data-action="update-lock"]').click();
  await page.locator(".api-notice", { hasText: "Updated lockfile" }).waitFor({ timeout: 20000 });
  await openStored(page);
  await page.locator("#lantern-phase", { hasText: "Drilling" }).waitFor({ timeout: 30000 });
  const heard = (await tones(page)).length;
  await page.locator('[data-action="runtime-act"][data-act="north"]').click();
  await page.locator("#lantern-audio", { hasText: "98 Hz" }).waitFor({ timeout: 10000 });
  assert.deepEqual((await tones(page)).slice(heard), [98]);
  let drillTick = 1;
  for (const drive of planDrillWin()) {
    drillTick += 1;
    const dir = drive.vx === 1 ? "east" : "south";
    await page.locator('[data-action="runtime-act"][data-act="' + dir + '"]').click();
    await page.locator("#lantern-tick", { hasText: "Tick " + drillTick }).waitFor({ timeout: 10000 });
  }
  await page.locator("#lantern-phase", { hasText: "Reached" }).waitFor();
  await page.locator("#lantern-audio", { hasText: "784 Hz" }).waitFor();
  assert.ok((await tones(page)).includes(784));
  await page.evaluate(async () => {
    const response = await fetch("/api/project/game-save", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        document: {
          foundationsApi: "9.0.0",
          profileName: "broken",
          fingerprint: "broken",
          slices: [{ moduleId: "org.cgp.sim-ledger", version: "9.0.0", payload: { broken: true } }],
        },
      }),
    });
    if (!response.ok) throw new Error("corrupt save was refused by the API");
  });
  await page.reload();
  await page.locator("#runtime-state[data-state='active']").waitFor({ timeout: 20000 });
  await page.locator('.nav-button[data-view="project"]').click();
  await openStored(page);
  await page.locator("#lantern-phase", { hasText: "Drilling" }).waitFor({ timeout: 30000 });
  await page.locator('[data-action="lantern-restore"]').click();
  await page.locator("#lantern-note", { hasText: "cannot be restored" }).waitFor({ timeout: 10000 });
  const note = await page.locator("#lantern-note").innerText();
  assert.equal(note.includes("Restored"), false, note);
  await page.locator('[data-action="shutdown"]').click();
  await page.locator("#lantern-phase", { hasText: "Stopped" }).waitFor();
  await postProfile(page, {
    profileId: "org.cgp.studio-project",
    name: "Moorline",
    description: "Stored boat",
    modules: MOOR.map((moduleId) => ({ moduleId, version: "1.0.0" })),
  });
  await page.locator('.nav-button[data-view="project"]').click();
  await page.locator('[data-action="update-lock"]').click();
  await page.locator(".api-notice", { hasText: "Updated lockfile" }).waitFor({ timeout: 20000 });
  await openStored(page);
  await page.locator("#lantern-phase", { hasText: "Underway" }).waitFor({ timeout: 30000 });
  let moorNote = await page.locator("#lantern-note").innerText();
  for (let step = 0; step < 12; step += 1) {
    if ((await page.locator("#lantern-phase").innerText()).includes("Berthed")) break;
    const previous = moorNote;
    await page.locator('[data-action="runtime-act"][data-act="east"]').click();
    await page.waitForFunction((prior) => (document.querySelector("#lantern-note")?.textContent ?? "") !== prior, previous);
    moorNote = await page.locator("#lantern-note").innerText();
  }
  await page.locator("#lantern-phase", { hasText: "Berthed" }).waitFor({ timeout: 10000 });
  await page.locator("#lantern-audio", { hasText: "buffer 8000 Hz" }).waitFor();
  await page.locator('[data-action="lantern-save"]').click();
  await page.locator("#lantern-note", { hasText: "beside the project profile" }).waitFor();
  await page.locator('[data-action="shutdown"]').click();
  await page.locator("#lantern-phase", { hasText: "Stopped" }).waitFor();
  await page.screenshot({ path: join(temporaryRoot, "studio-drill.png"), fullPage: true });
  assert.deepEqual(errors, []);
  console.log("Studio stored projects launched, failed closed, and restored a save across reload.");
} finally {
  await browser.close();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  makeWritable(temporaryRoot);
  rmSync(temporaryRoot, { recursive: true, force: true });
}
