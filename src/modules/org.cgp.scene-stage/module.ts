import type { LifecycleContext, ModuleImplementation } from "../../foundations/host.ts";
import { stepWorld, type WorldBody } from "../physics-aabb.ts";
import type { ModuleSurface } from "../provider-select.ts";
import { emptyScene, sceneError, scenePreview, worldSprites, type SceneDocument, type SceneEntity } from "../scene.ts";
import { bytesFromBase64, decodeWavPcm } from "../wav-pcm.ts";

type Stage = { scene: SceneDocument; tick: number; lastMs: number; note: string };

export const surface: ModuleSurface = {
  capability: "cgp.scene",
  version: "1.0.0",
  components: [
    { type: "player", label: "Player", fields: [{ key: "speed", label: "Speed", kind: "number", min: 0, max: 64 }] },
    {
      type: "objective",
      label: "Objective",
      fields: [
        { key: "target", label: "Target id", kind: "text" },
        { key: "kind", label: "touch or avoid", kind: "text" },
      ],
    },
  ],
};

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

function field(entity: SceneEntity, name: string): Record<string, string | number | boolean> | undefined {
  for (const component of entity.components) {
    if (component.type === "field" && component.name === name) return component.values;
  }
  return undefined;
}

function movePlayer(scene: SceneDocument, action: string): void {
  const player = scene.entities.find((entity) => field(entity, "player"));
  if (!player) throw new Error("Scene stage action is unknown.");
  const speedValue = field(player, "player")?.speed;
  const speed = typeof speedValue === "number" ? speedValue : 8;
  if (action === "east") player.transform.x += speed;
  else if (action === "west") player.transform.x -= speed;
  else if (action === "south") player.transform.y += speed;
  else if (action === "north") player.transform.y -= speed;
  else throw new Error("Scene stage action is unknown.");
}

function verdict(scene: SceneDocument): string {
  const sprites = new Map(worldSprites(scene).map((item) => [item.id, item]));
  for (const entity of scene.entities) {
    const objective = field(entity, "objective");
    if (!objective || typeof objective.target !== "string") continue;
    const self = sprites.get(entity.id);
    const target = sprites.get(objective.target);
    if (!self || !target) continue;
    const hit = self.x < target.x + target.w && self.x + self.w > target.x && self.y < target.y + target.h && self.y + self.h > target.y;
    if (!hit) continue;
    if (objective.kind === "touch") return "Win";
    if (objective.kind === "avoid") return "Fail";
  }
  return "";
}

function wavTone(scene: SceneDocument, cue: string): { cue: string; pcm: number[]; sampleRate: number; channel: string; gain: number } | undefined {
  const asset = scene.assets.find((item) => item.mime === "audio/wav");
  if (!asset) return undefined;
  try {
    const decoded = decodeWavPcm(bytesFromBase64(asset.data));
    const pcm = decoded.pcm.slice(0, 4000);
    if (!pcm.length) return undefined;
    return { cue, pcm, sampleRate: decoded.sampleRate, channel: "sfx", gain: 0.2 };
  } catch {
    return undefined;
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
          actions: [
            { id: "step", label: "Step" },
            { id: "north", label: "North" },
            { id: "west", label: "West" },
            { id: "south", label: "South" },
            { id: "east", label: "East" },
          ],
          keys: { " ": "step", w: "north", a: "west", s: "south", d: "east" },
          devices: ["keyboard", "button", "gamepad"],
        };
      },
    });
    ctx.contribute("runtime.act", {
      id: "act",
      payload(input: unknown) {
        const action = input && typeof input === "object" && "action" in input ? (input as { action?: unknown }).action : undefined;
        if (action === "east" || action === "west" || action === "north" || action === "south") movePlayer(stage.scene, String(action));
        else if (action !== "step") throw new Error("Scene stage action is unknown.");
        const started = Date.now();
        if (action === "step") {
          const stepped = stepWorld(bodies(stage.scene), 1, 1);
          applyBodies(stage.scene, stepped.bodies);
          const triggers = stepped.hits.filter((hit) => hit.trigger).length;
          stage.lastMs = Math.max(0, Date.now() - started);
          stage.tick += 1;
          const outcome = verdict(stage.scene);
          stage.note = "Tick " + stage.tick + " · " + stage.lastMs + " ms · triggers " + triggers + (outcome ? " · " + outcome : "");
          return { note: stage.note, cue: outcome === "Win" || triggers > 0 ? "hit" : "step" };
        }
        stage.lastMs = 0;
        stage.tick += 1;
        const outcome = verdict(stage.scene);
        stage.note = "Tick " + stage.tick + " · " + String(action) + (outcome ? " · " + outcome : "");
        return { note: stage.note, cue: outcome === "Win" ? "hit" : "step" };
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
        const name = typeof cue === "string" ? cue : "";
        const played = wavTone(stage.scene, name || "step");
        if (played && (name === "hit" || name === "step")) return played;
        if (name === "hit") return { cue: name, hz: 520, ms: 90, channel: "sfx" };
        if (name === "step") return { cue: name, hz: 180, ms: 30, channel: "sfx" };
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
