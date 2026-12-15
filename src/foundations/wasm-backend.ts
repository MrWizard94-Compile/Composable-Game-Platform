import { Worker } from "node:worker_threads";
import { createIsolateBackend, inspectWasm, type GuestProcess, type HostBudget, type IsolateBackend, type LogBudget, type ResourceUsage } from "./wasm-isolate.ts";

export type { HostBudget, LogBudget, ResourceUsage };
export { inspectWasm };
export type WasmBackend = IsolateBackend;

type WorkerMessage = { id?: number; ok?: boolean; text?: string; phase?: string };

/**
 * Isolated WebAssembly backend.
 * `open` starts one composition. Its workers and memories belong to that composition
 * and die on `release`. `release` resolves after the workers have exited.
 * The host waits on a promise. It never calls `Atomics.wait`.
 */
export function createWasmBackend(options?: {
  maxHookMs?: number;
  maxMemoryBytes?: number;
  maxBinaryBytes?: number;
  allowCapabilities?: readonly string[];
  host?: HostBudget;
  log?: Partial<LogBudget>;
}): WasmBackend {
  return createIsolateBackend({
    id: "wasm-isolate",
    supportsHeap: true,
    maxHookMs: options?.maxHookMs,
    maxMemoryBytes: options?.maxMemoryBytes,
    maxBinaryBytes: options?.maxBinaryBytes,
    allowCapabilities: options?.allowCapabilities,
    host: options?.host,
    log: options?.log,
    spawn(heapMb) {
      const young = Math.min(4, heapMb);
      const worker = new Worker(new URL("./wasm-worker.mjs", import.meta.url), {
        resourceLimits: {
          maxOldGenerationSizeMb: heapMb,
          maxYoungGenerationSizeMb: young,
          codeRangeSizeMb: 8,
          stackSizeMb: 1,
        },
      });
      worker.unref();
      return nodeProcess(worker);
    },
  });
}

function nodeProcess(worker: Worker): GuestProcess {
  return {
    postMessage(message, transfer) {
      worker.postMessage(message, transfer ? [...transfer] : []);
    },
    addMessageListener(listener) {
      worker.on("message", listener as (message: WorkerMessage) => void);
    },
    removeMessageListener(listener) {
      worker.off("message", listener as (message: WorkerMessage) => void);
    },
    addErrorListener(listener) {
      worker.on("error", listener);
    },
    removeErrorListener(listener) {
      worker.off("error", listener);
    },
    async terminate() {
      // Node's termination promise resolves on worker exit. Never substitute
      // a timeout or a rejected termination for verified resource retirement.
      await worker.terminate();
    },
  };
}
