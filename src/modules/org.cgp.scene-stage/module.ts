import type { LifecycleContext, ModuleImplementation } from "../../foundations/host.ts";
import { stepWorld, type WorldBody } from "../physics-aabb.ts";
import { emptyScene, sceneError, scenePreview, worldSprites, type SceneDocument } from "../scene.ts";

type Stage = { scene: SceneDocument; tick: number; lastMs: number; note: string };

function stageOf(kept: unknown): Stage {
  if (!kept || typeof kept !== "object" || !("scene" in kept)) throw new Error("Scene stage has no composition state.");
  return kept as Stage;
}

function loadScene(input: unknown): SceneDocument {
  if (!input || typeof input !== "object" || !("scene" in input)) return emptyScene();
  const scene = (input as { scene?: unknown }).scene;
  const problem = sceneError(scene);
  if (problem) throw new Error(problem);
  return JSON.parse(JSON.stringify(scene)) as SceneDocument;
}

function bodies(scene: SceneDocument): WorldBody[] {
  const sprites = new Map(worldSprites(scene).map((item) => [item.id, item]));
  const list: WorldBody[] = [];
  for (const entity of scene.entities) {
    const body = entity.components.find((item) => item.type === "body");
    if (!body || body.type !== "body") continue;
    const sprite = sprites.get(entity.id);
    const world = sprite ?? { x: entity.transform.x, y: entity.transform.y, w: 16, h: 16 };
    list.push({
      id: entity.id,
      x: world.x,
      y: world.y,
      w: world.w,
      h: world.h,
      vx: body.vx,
      vy: body.vy,
      ax: 0,
      ay: 0,
      solid: body.solid,
      fixed: !body.dynamic,
      gravity: body.gravity,
      layer: body.layer,
      mask: body.mask,
    });
  }
  return list;
}

function applyBodies(scene: SceneDocument, stepped: WorldBody[]): void {
  const before = new Map(bodies(scene).map((item) => [item.id, item]));
  for (const entity of scene.entities) {
    const next = stepped.find((item) => item.id === entity.id);
    const prev = before.get(entity.id);
    const body = entity.components.find((item) => item.type === "body");
    if (!next || !prev || !body || body.type !== "body") continue;
    entity.transform.x += next.x - prev.x;
    entity.transform.y += next.y - prev.y;
    body.vx = next.vx;
    body.vy = next.vy;
  }
}

export const implementation: ModuleImplementation = {
  register(ctx) {
    const stage: Stage = { scene: emptyScene(), tick: 0, lastMs: 0, note: "Empty scene." };
    ctx.keep(stage);
    ctx.contribute("runtime.seed", {
      id: "seed",
      payload(input: unknown) {
        stage.scene = loadScene(input);
        stage.tick = 0;
        stage.note = stage.scene.entities.length + " objects.";
        return {};
      },
    });
    ctx.contribute("runtime.bindings", {
      id: "bindings",
      payload() {
        return {
          actions: [{ id: "step", label: "Step" }],
          keys: { " ": "step" },
          devices: ["keyboard", "button", "gamepad"],
        };
      },
    });
    ctx.contribute("runtime.act", {
      id: "act",
      payload(input: unknown) {
        const action = input && typeof input === "object" && "action" in input ? (input as { action?: unknown }).action : undefined;
        if (action !== "step") throw new Error("Scene stage action is unknown.");
        const started = Date.now();
        const stepped = stepWorld(bodies(stage.scene), 1, 1);
        applyBodies(stage.scene, stepped.bodies);
        stage.tick += 1;
        stage.lastMs = Math.max(0, Date.now() - started);
        const triggers = stepped.hits.filter((hit) => hit.trigger).length;
        stage.note = "Tick " + stage.tick + " · " + stage.lastMs + " ms · triggers " + triggers;
        return { note: stage.note, cue: triggers > 0 ? "hit" : "step" };
      },
    });
    ctx.contribute("runtime.frame", {
      id: "frame",
      payload() {
        return scenePreview(stage.scene);
      },
    });
    ctx.contribute("runtime.status", {
      id: "status",
      payload() {
        return { phase: stage.scene.name, detail: stage.note, terminal: false, title: "Scene" };
      },
    });
    ctx.contribute("runtime.tone", {
      id: "tone",
      payload(input: unknown) {
        const cue = input && typeof input === "object" && "cue" in input ? (input as { cue?: unknown }).cue : undefined;
        if (cue === "hit") return { cue, hz: 520, ms: 90, channel: "sfx" };
        if (cue === "step") return { cue, hz: 180, ms: 30, channel: "sfx" };
        throw new Error("Scene tone cue is unknown.");
      },
    });
    ctx.contribute("runtime.clock", {
      id: "clock",
      payload() {
        return { mode: "fixed", hz: 10 };
      },
    });
    ctx.contribute("runtime.assets", {
      id: "assets",
      payload() {
        return {
          assets: stage.scene.assets.map((asset) => ({ path: asset.id, kind: asset.mime, label: asset.name })),
        };
      },
    });
    ctx.contribute("runtime.panel", {
      id: "panel",
      payload() {
        const missing = stage.scene.entities.flatMap((entity) => entity.components)
          .filter((item) => item.type === "sprite" && item.asset && !stage.scene.assets.some((asset) => asset.id === item.asset));
        return {
          lines: [
            stage.scene.entities.length + " objects · grid " + stage.scene.grid,
            missing.length ? "Missing assets: " + missing.length : "Assets match the scene.",
          ],
        };
      },
    });
  },
  exportState(ctx) {
    return { scene: stageOf(ctx.kept()).scene, tick: stageOf(ctx.kept()).tick };
  },
  importState(ctx, saved: unknown) {
    const row = saved && typeof saved === "object" ? saved as { scene?: unknown; tick?: unknown } : undefined;
    const problem = sceneError(row?.scene);
    if (problem || typeof row?.tick !== "number") throw new Error(problem ?? "Scene save is invalid.");
    const stage = stageOf(ctx.kept());
    stage.scene = JSON.parse(JSON.stringify(row.scene)) as SceneDocument;
    stage.tick = row.tick;
    stage.note = "Restored tick " + stage.tick + ".";
  },
  shutdown(ctx: LifecycleContext) {
    const stage = stageOf(ctx.kept());
    stage.note = "Stopped.";
  },
};
