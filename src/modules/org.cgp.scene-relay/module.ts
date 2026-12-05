import type { LifecycleContext, ModuleImplementation } from "../../foundations/host.ts";
import type { ModuleSurface } from "../provider-select.ts";
import { emptyScene, sceneError, scenePreview, type SceneDocument } from "../scene.ts";

type Relay = { scene: SceneDocument; tick: number; note: string };

export const surface: ModuleSurface = {
  capability: "cgp.scene",
  version: "1.0.0",
  components: [
    { type: "marker", label: "Marker", fields: [{ key: "note", label: "Note", kind: "text" }] },
  ],
};

function relayOf(kept: unknown): Relay {
  if (!kept || typeof kept !== "object" || !("scene" in kept)) throw new Error("Scene relay has no composition state.");
  return kept as Relay;
}

function loadScene(input: unknown): SceneDocument {
  if (!input || typeof input !== "object" || !("scene" in input)) return emptyScene();
  const scene = (input as { scene?: unknown }).scene;
  const problem = sceneError(scene);
  if (problem) throw new Error(problem);
  return JSON.parse(JSON.stringify(scene)) as SceneDocument;
}

export const implementation: ModuleImplementation = {
  register(ctx) {
    const relay: Relay = { scene: emptyScene(), tick: 0, note: "Relay idle." };
    ctx.keep(relay);
    ctx.contribute("runtime.seed", {
      id: "seed",
      payload(input: unknown) {
        relay.scene = loadScene(input);
        relay.tick = 0;
        relay.note = "Relay objects " + relay.scene.entities.length + ".";
        return {};
      },
    });
    ctx.contribute("runtime.bindings", {
      id: "bindings",
      payload() {
        return { actions: [{ id: "step", label: "Step" }], keys: { " ": "step" }, devices: ["keyboard", "button"] };
      },
    });
    ctx.contribute("runtime.act", {
      id: "act",
      payload(input: unknown) {
        const action = input && typeof input === "object" && "action" in input ? (input as { action?: unknown }).action : undefined;
        if (action !== "step") throw new Error("Scene relay action is unknown.");
        relay.tick += 1;
        relay.note = "Relay tick " + relay.tick + " · " + relay.scene.entities.length + " objects";
        return { note: relay.note, cue: "step" };
      },
    });
    ctx.contribute("runtime.frame", { id: "frame", payload() { return scenePreview(relay.scene); } });
    ctx.contribute("runtime.status", {
      id: "status",
      payload() {
        return { phase: "Relay", detail: relay.note, terminal: false, title: "Relay" };
      },
    });
    ctx.contribute("runtime.tone", {
      id: "tone",
      payload(input: unknown) {
        const cue = input && typeof input === "object" && "cue" in input ? (input as { cue?: unknown }).cue : "step";
        return { cue, pcm: [0, 0.2, 0, -0.2], sampleRate: 8000, channel: "sfx", gain: 0.2 };
      },
    });
    ctx.contribute("runtime.clock", { id: "clock", payload() { return { mode: "manual" }; } });
    ctx.contribute("runtime.assets", {
      id: "assets",
      payload() {
        return { assets: relay.scene.assets.map((asset) => ({ path: asset.id, kind: asset.mime, label: asset.name })) };
      },
    });
    ctx.contribute("runtime.panel", {
      id: "panel",
      payload() {
        return { lines: ["Relay does not simulate bodies.", relay.scene.entities.length + " objects"] };
      },
    });
  },
  exportState(ctx) {
    const relay = relayOf(ctx.kept());
    return { tick: relay.tick, note: relay.note };
  },
  importState(ctx, saved: unknown) {
    const row = saved && typeof saved === "object" ? saved as { tick?: unknown; note?: unknown } : undefined;
    if (typeof row?.tick !== "number" || typeof row.note !== "string") throw new Error("Relay save is invalid.");
    const relay = relayOf(ctx.kept());
    relay.tick = row.tick;
    relay.note = row.note;
  },
  shutdown(ctx: LifecycleContext) {
    relayOf(ctx.kept()).note = "Relay stopped.";
  },
};
