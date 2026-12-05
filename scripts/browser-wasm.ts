import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, existsSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { chromium } from "playwright";
import { templateGuest, wasiGuest } from "../src/foundations/wasm-build.ts";
import type { BrowserBoundaryReport, BrowserServiceAuthority } from "./browser-compose-entry.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
};

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Browser test server has no port."));
        return;
      }
      resolve(address.port);
    });
  });
}

/**
 * Loads the real browser worker in Chromium and runs one accepted guest and one refused guest.
 * This is not the Node worker pretending to be a page.
 */
export async function runBrowserWasmCheck(): Promise<void> {
  const store = Buffer.from(templateGuest()).toString("base64");
  const wasi = Buffer.from(wasiGuest()).toString("base64");
  const pageHtml = `<!doctype html><meta charset="utf-8"><title>browser isolate</title>`;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/" || url.pathname === "/harness.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(pageHtml);
      return;
    }
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (relative.includes("..")) {
      response.writeHead(403);
      response.end();
      return;
    }
    const path = join(root, relative);
    if (!existsSync(path)) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" });
    response.end(readFileSync(path));
  });
  const port = await listen(server);
  const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage();
    const failed: string[] = [];
    page.on("pageerror", (error) => failed.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/harness.html`);
    const result = await page.evaluate(
      async ({ storeBytes, wasiBytes }) => {
        const decode = (encoded: string) => {
          const binary = atob(encoded);
          const out = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
          return out;
        };
        const run = (encoded: string) =>
          new Promise<{ ok: boolean; text: string; realWorker: boolean }>((resolve) => {
            const worker = new Worker(new URL("/src/foundations/wasm-worker-browser.mjs", location.origin), { type: "module" });
            const timer = setTimeout(() => {
              worker.terminate();
              resolve({ ok: false, text: "timed out", realWorker: worker instanceof Worker });
            }, 5000);
            worker.onmessage = (event: MessageEvent<{ ok?: boolean; text?: string; phase?: string }>) => {
              if (event.data?.phase === "executing") return;
              const text = event.data?.text ?? "";
              if (text === "loaded") {
                worker.postMessage({ id: 2, op: "hook", hook: 0, json: "{}", maxBytes: 65536 });
                return;
              }
              clearTimeout(timer);
              worker.terminate();
              resolve({ ok: event.data?.ok === true, text, realWorker: worker instanceof Worker });
            };
            worker.onerror = (event) => {
              clearTimeout(timer);
              resolve({ ok: false, text: event.message || "worker error", realWorker: worker instanceof Worker });
            };
            worker.postMessage({ id: 1, op: "load", wasm: decode(encoded), allowLog: false, maxBytes: 65536, maxBinaryBytes: 65536 });
          });
        return { good: await run(storeBytes), bad: await run(wasiBytes) };
      },
      { storeBytes: store, wasiBytes: wasi },
    );
    if (failed.length > 0) throw new Error(failed.join("\n"));
    if (!result.good.realWorker || !result.good.ok || !result.good.text.includes("starter")) {
      throw new Error(`Browser guest did not run: ${JSON.stringify(result.good)}`);
    }
    if (result.bad.ok || !/Unauthorized import wasi_snapshot_preview1/.test(result.bad.text)) {
      throw new Error(`Browser guest accepted a forbidden import: ${JSON.stringify(result.bad)}`);
    }
  } finally {
    await browser.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

/**
 * Bundles the host and runs `createBrowserWasmBackend()` inside Chromium.
 * The worker is the browser's Worker, not a test double.
 */
export async function runBrowserCompositionCheck(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "cgp-browser-"));
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/" || url.pathname === "/harness.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><meta charset=\"utf-8\"><title>browser composition</title>");
      return;
    }
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (relative.includes("..")) {
      response.writeHead(403);
      response.end();
      return;
    }
    const path = join(dir, relative);
    if (!existsSync(path)) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": types[extname(path)] ?? "text/javascript; charset=utf-8" });
    response.end(readFileSync(path));
  });
  try {
    await esbuild.build({
      absWorkingDir: root,
      entryPoints: ["scripts/browser-compose-entry.ts"],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      // Native await does not call Promise.prototype.then. Chromium has no
      // async-context API, so the page's composition frame follows lowered awaits.
      supported: { "async-await": false },
      outfile: join(dir, "compose.js"),
    });
    // esbuild leaves `new URL("./wasm-worker-browser.mjs", import.meta.url)` intact.
    // Publish that module and the runtime it imports beside the bundle so Chromium loads the real worker.
    cpSync(join(root, "src/foundations/wasm-worker-browser.mjs"), join(dir, "wasm-worker-browser.mjs"));
    cpSync(join(root, "src/foundations/wasm-guest-runtime.mjs"), join(dir, "wasm-guest-runtime.mjs"));
    const port = await listen(server);
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    try {
      const page = await browser.newPage();
      const failed: string[] = [];
      page.on("pageerror", (error) => failed.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") failed.push(message.text());
      });
      await page.goto(`http://127.0.0.1:${port}/harness.html`);
      const report = await page.evaluate(async (href: string) => {
        const loaded = (await import(href)) as {
          runBrowserComposition: () => Promise<{
            active: boolean;
            contributionId: string;
            wasi: string;
            padded: boolean;
            paddedDetail: string;
            sessions: number;
            detail: string;
          }>;
          runBrowserBoundary: () => Promise<{
            active: boolean;
            detail: string;
            piped: unknown;
            copied: boolean;
            service: unknown;
            serviceCopied: boolean;
            refused: boolean;
            refusedMessage: string;
            lateSkipped: boolean;
            still: unknown;
            jsToGuest: unknown;
            guestToJs: unknown;
            sessions: number;
            guests: number;
          }>;
        };
        return {
          composition: await loaded.runBrowserComposition(),
          boundary: await loaded.runBrowserBoundary(),
        };
      }, "/compose.js");
      if (failed.length > 0) throw new Error(failed.join("\n"));
      if (report.composition.active !== true || report.composition.contributionId !== "starter") {
        throw new Error(`Browser composition did not contribute: ${JSON.stringify(report.composition)}`);
      }
      if (typeof report.composition.wasi !== "string" || !/Unauthorized import wasi_snapshot_preview1/.test(report.composition.wasi)) {
        throw new Error(`Browser composition accepted a forbidden import: ${JSON.stringify(report.composition)}`);
      }
      if (report.composition.padded !== true) {
        throw new Error(`Browser composition tied binary size to linear memory: ${JSON.stringify(report.composition)}`);
      }
      if (report.composition.sessions !== 0) {
        throw new Error(`Browser composition left a session open: ${JSON.stringify(report.composition)}`);
      }
      const boundary = report.boundary;
      if (boundary.active !== true || JSON.stringify(boundary.piped) !== JSON.stringify({ n: 1 }) || boundary.copied !== true) {
        throw new Error(`Browser boundary did not copy a call: ${JSON.stringify(boundary)}`);
      }
      if (JSON.stringify(boundary.service) !== JSON.stringify({ n: 1 }) || boundary.serviceCopied !== true) {
        throw new Error(`Browser boundary did not copy a service call: ${JSON.stringify(boundary)}`);
      }
      if (boundary.refused !== true || boundary.lateSkipped !== true || !/not JSON \(function\)/.test(boundary.refusedMessage)) {
        throw new Error(`Browser boundary accepted a non-JSON value: ${JSON.stringify(boundary)}`);
      }
      if (JSON.stringify(boundary.still) !== JSON.stringify({ n: 2 })) {
        throw new Error(`Browser boundary stopped the guest after a refused call: ${JSON.stringify(boundary)}`);
      }
      const fromJs = boundary.jsToGuest as { n?: unknown; label?: unknown } | null;
      if (!fromJs || fromJs.n !== 4 || fromJs.label !== "js") {
        throw new Error(`Browser boundary did not restore a JavaScript slice into the guest: ${JSON.stringify(boundary)}`);
      }
      const fromGuest = boundary.guestToJs as { n?: unknown; label?: unknown } | null;
      if (!fromGuest || fromGuest.n !== 9 || fromGuest.label !== "guest") {
        throw new Error(`Browser boundary did not restore a guest slice into JavaScript: ${JSON.stringify(boundary)}`);
      }
      if (boundary.sessions !== 0 || boundary.guests !== 0) {
        throw new Error(`Browser boundary left a session open: ${JSON.stringify(boundary)}`);
      }
    } finally {
      await browser.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    rmSync(dir, { recursive: true, force: true });
  }
}

export type BrowserSimReport = {
  mixed: boolean;
  continuous: unknown;
  resumed: unknown;
  heardContinuous: unknown;
  heardResumed: unknown;
  race: unknown;
  raceHeard: unknown;
  sameTick: number;
  blockedLedger: unknown;
  blockedWitness: unknown;
  blocked: boolean;
  orderedLedger: unknown;
  orderedHeard: unknown;
  pairedEarly: unknown;
  pairedLate: unknown;
  subscriberLedger: unknown;
  subscriberWitness: unknown;
  subscriberLate: unknown;
  context: {
    importOwn: string;
    foreignOk: boolean;
    exportOwn: string;
    exportRestore: string;
    pairHeld: boolean;
    pairA: unknown;
    pairB: unknown;
    authority: BrowserServiceAuthority;
    subscriberOwn: string;
    subscriberLedger: unknown;
    subscriberLate: unknown;
  };
  sessions: number;
  guests: number;
  memoryBytes: number;
  binaryBytes: number;
};

/**
 * Runs the mixed simulation proof in Chromium through `createBrowserWasmBackend()`.
 */
export async function runBrowserSimulationCheck(): Promise<BrowserSimReport> {
  const dir = mkdtempSync(join(tmpdir(), "cgp-browser-sim-"));
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/" || url.pathname === "/harness.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><meta charset=\"utf-8\"><title>browser simulation</title>");
      return;
    }
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (relative.includes("..")) {
      response.writeHead(403);
      response.end();
      return;
    }
    const path = join(dir, relative);
    if (!existsSync(path)) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": types[extname(path)] ?? "text/javascript; charset=utf-8" });
    response.end(readFileSync(path));
  });
  try {
    await esbuild.build({
      absWorkingDir: root,
      entryPoints: ["scripts/browser-compose-entry.ts"],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      // Native await does not call Promise.prototype.then. Chromium has no
      // async-context API, so the page's composition frame follows lowered awaits.
      supported: { "async-await": false },
      outfile: join(dir, "compose.js"),
    });
    cpSync(join(root, "src/foundations/wasm-worker-browser.mjs"), join(dir, "wasm-worker-browser.mjs"));
    cpSync(join(root, "src/foundations/wasm-guest-runtime.mjs"), join(dir, "wasm-guest-runtime.mjs"));
    const port = await listen(server);
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    try {
      const page = await browser.newPage();
      const failed: string[] = [];
      page.on("pageerror", (error) => failed.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") failed.push(message.text());
      });
      await page.goto(`http://127.0.0.1:${port}/harness.html`);
      const report = await page.evaluate(async (href: string) => {
        const loaded = (await import(href)) as { runBrowserSimulation: () => Promise<BrowserSimReport> };
        return loaded.runBrowserSimulation();
      }, "/compose.js");
      if (failed.length > 0) throw new Error(failed.join("\n"));
      return report;
    } finally {
      await browser.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await runBrowserWasmCheck();
  await runBrowserCompositionCheck();
  await runBrowserSimulationCheck();
  console.log("browser wasm ok");
}
