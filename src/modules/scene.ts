/**
 * Versioned scene document. Foundations do not import this file.
 * The editor and `org.cgp.scene-stage` share it. It does not name a shipped game.
 */

import type { Frame } from "./frame.ts";

export const SCENE_FORMAT = "cgp.scene/1";

export type Transform = { x: number; y: number; rotation: number; scaleX: number; scaleY: number };
export type SpriteComponent = { type: "sprite"; w: number; h: number; fill: string; asset?: string };
export type BodyComponent = {
  type: "body";
  dynamic: boolean;
  solid: boolean;
  vx: number;
  vy: number;
  gravity: boolean;
  layer: number;
  mask: number;
};
export type FieldComponent = { type: "field"; name: string; values: Record<string, string | number | boolean> };
export type SceneComponent = SpriteComponent | BodyComponent | FieldComponent;
export type SceneEntity = {
  id: string;
  name: string;
  parent: string | null;
  transform: Transform;
  components: SceneComponent[];
};
export type SceneAsset = { id: string; name: string; mime: string; data: string };
export type SceneDocument = {
  format: typeof SCENE_FORMAT;
  name: string;
  camera: { x: number; y: number; zoom: number };
  grid: number;
  entities: SceneEntity[];
  assets: SceneAsset[];
};

const COLOR = /^#[0-9a-fA-F]{6}$/;
const ID = /^[a-z][a-z0-9-]{0,24}$/;
const MIME = new Set(["image/png", "image/jpeg", "audio/wav", "application/json"]);

export function emptyScene(name = "Untitled scene"): SceneDocument {
  return {
    format: SCENE_FORMAT,
    name,
    camera: { x: 0, y: 0, zoom: 1 },
    grid: 8,
    entities: [],
    assets: [],
  };
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function sceneError(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Scene is not an object.";
  const scene = value as SceneDocument;
  if (scene.format !== SCENE_FORMAT) return "Scene format is not cgp.scene/1.";
  if (typeof scene.name !== "string" || scene.name.length < 1 || scene.name.length > 80) return "Scene name is invalid.";
  if (!scene.camera || !finite(scene.camera.x) || !finite(scene.camera.y) || !finite(scene.camera.zoom)) return "Scene camera is invalid.";
  if (scene.camera.zoom < 0.25 || scene.camera.zoom > 4) return "Scene zoom is out of range.";
  if (scene.grid !== 0 && scene.grid !== 8 && scene.grid !== 16) return "Scene grid is invalid.";
  if (!Array.isArray(scene.entities) || scene.entities.length > 128) return "Scene entities are missing or too many.";
  if (!Array.isArray(scene.assets) || scene.assets.length > 32) return "Scene assets are missing or too many.";
  const ids = new Set<string>();
  for (const entity of scene.entities) {
    if (!entity || typeof entity !== "object" || !ID.test(entity.id) || ids.has(entity.id)) return "Scene entity id is invalid.";
    ids.add(entity.id);
    if (typeof entity.name !== "string" || entity.name.length < 1 || entity.name.length > 40) return "Scene entity name is invalid.";
    if (entity.parent !== null && !ID.test(entity.parent)) return "Scene parent is invalid.";
    const transform = entity.transform;
    if (!transform || ![transform.x, transform.y, transform.rotation, transform.scaleX, transform.scaleY].every(finite)) return "Scene transform is invalid.";
    if (Math.abs(transform.x) > 10000 || Math.abs(transform.y) > 10000) return "Scene position is out of range.";
    if (transform.scaleX <= 0 || transform.scaleY <= 0 || transform.scaleX > 8 || transform.scaleY > 8) return "Scene scale is out of range.";
    if (!Array.isArray(entity.components) || entity.components.length > 8) return "Scene components are invalid.";
    const seen = new Set<string>();
    let sprites = 0;
    let bodies = 0;
    for (const component of entity.components) {
      if (!component || typeof component !== "object" || typeof component.type !== "string") return "Scene component is invalid.";
      if (component.type !== "field" && seen.has(component.type)) return "Scene component is invalid.";
      if (component.type !== "field") seen.add(component.type);
      if (component.type === "sprite") {
        sprites += 1;
        if (!finite(component.w) || !finite(component.h) || component.w <= 0 || component.h <= 0 || component.w > 2048 || component.h > 2048) return "Sprite size is invalid.";
        if (!COLOR.test(component.fill)) return "Sprite color is invalid.";
        if (component.asset !== undefined && !ID.test(component.asset)) return "Sprite asset id is invalid.";
      } else if (component.type === "body") {
        bodies += 1;
        if (typeof component.dynamic !== "boolean" || typeof component.solid !== "boolean" || typeof component.gravity !== "boolean") return "Body flags are invalid.";
        if (![component.vx, component.vy].every(finite)) return "Body velocity is invalid.";
        if (!Number.isSafeInteger(component.layer) || !Number.isSafeInteger(component.mask) || component.layer < 0 || component.mask < 0 || component.layer > 255 || component.mask > 255) return "Body filter is invalid.";
      } else if (component.type === "field") {
        if (!ID.test(component.name)) return "Component name is invalid.";
        if (seen.has("field:" + component.name)) return "Scene component is invalid.";
        seen.add("field:" + component.name);
        const values = component.values;
        if (!values || typeof values !== "object" || Array.isArray(values)) return "Component values are invalid.";
        const keys = Object.keys(values);
        if (keys.length > 8) return "Component has too many fields.";
        for (const key of keys) {
          if (!ID.test(key)) return "Component field name is invalid.";
          const value = values[key];
          if (typeof value === "boolean") continue;
          if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 10000) continue;
          if (typeof value === "string" && value.length <= 40 && !value.includes("\0")) continue;
          return "Component field value is invalid.";
        }
      } else return "Scene component type is unknown.";
    }
    if (sprites > 1 || bodies > 1) return "An entity has one sprite and one body.";
  }
  for (const entity of scene.entities) {
    if (entity.parent !== null && !ids.has(entity.parent)) return "Scene parent is missing.";
    const seen = new Set<string>();
    let cursor: string | null = entity.id;
    for (let depth = 0; cursor; depth += 1) {
      if (depth > 8 || seen.has(cursor)) return "Scene parent chain is too deep or cyclic.";
      seen.add(cursor);
      cursor = scene.entities.find((item) => item.id === cursor)?.parent ?? null;
    }
  }
  let bytes = 0;
  const assetIds = new Set<string>();
  for (const asset of scene.assets) {
    if (!asset || !ID.test(asset.id) || assetIds.has(asset.id)) return "Scene asset id is invalid.";
    assetIds.add(asset.id);
    if (typeof asset.name !== "string" || asset.name.length < 1 || asset.name.length > 80) return "Scene asset name is invalid.";
    if (!MIME.has(asset.mime)) return "Scene asset type is not supported.";
    if (typeof asset.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(asset.data)) return "Scene asset data is not base64.";
    bytes += asset.data.length;
    if (bytes > 700_000) return "Scene assets are too large.";
  }
  for (const entity of scene.entities) {
    const sprite = entity.components.find((item) => item.type === "sprite");
    if (sprite?.type === "sprite" && sprite.asset && !assetIds.has(sprite.asset)) return "Sprite asset is missing.";
  }
  return undefined;
}

function clone(scene: SceneDocument): SceneDocument {
  return JSON.parse(JSON.stringify(scene)) as SceneDocument;
}

export function snap(value: number, grid: number): number {
  if (grid === 0) return value;
  return Math.round(value / grid) * grid;
}

function nextId(scene: SceneDocument, prefix: string): string {
  let n = scene.entities.length + scene.assets.length + 1;
  let id = prefix;
  while (scene.entities.some((item) => item.id === id) || scene.assets.some((item) => item.id === id)) {
    id = prefix + "-" + n;
    n += 1;
  }
  return id;
}

export function addSprite(scene: SceneDocument): SceneDocument {
  const next = clone(scene);
  const id = nextId(next, "object");
  next.entities.push({
    id,
    name: "Object " + (next.entities.length + 1),
    parent: null,
    transform: { x: snap(48, next.grid), y: snap(48, next.grid), rotation: 0, scaleX: 1, scaleY: 1 },
    components: [{ type: "sprite", w: 32, h: 32, fill: "#7ee0ff" }],
  });
  return next;
}

export function duplicateEntity(scene: SceneDocument, id: string): SceneDocument {
  const source = scene.entities.find((item) => item.id === id);
  if (!source) throw new Error("Nothing is selected.");
  const next = clone(scene);
  const entity = JSON.parse(JSON.stringify(source)) as SceneEntity;
  entity.id = nextId(next, "object");
  entity.name = source.name + " copy";
  entity.transform = { ...entity.transform, x: snap(entity.transform.x + 16, next.grid) };
  next.entities.push(entity);
  return next;
}

export function deleteEntity(scene: SceneDocument, id: string): SceneDocument {
  if (!scene.entities.some((item) => item.id === id)) throw new Error("Nothing is selected.");
  const next = clone(scene);
  next.entities = next.entities
    .filter((item) => item.id !== id)
    .map((item) => (item.parent === id ? { ...item, parent: null } : item));
  return next;
}

export function setParent(scene: SceneDocument, id: string, parent: string | null): SceneDocument {
  const next = clone(scene);
  const entity = next.entities.find((item) => item.id === id);
  if (!entity) throw new Error("Nothing is selected.");
  entity.parent = parent;
  const problem = sceneError(next);
  if (problem) throw new Error(problem);
  return next;
}

export function patchTransform(scene: SceneDocument, id: string, patch: Partial<Transform>): SceneDocument {
  const next = clone(scene);
  const entity = next.entities.find((item) => item.id === id);
  if (!entity) throw new Error("Nothing is selected.");
  entity.transform = {
    ...entity.transform,
    ...patch,
    x: patch.x !== undefined ? snap(patch.x, next.grid) : entity.transform.x,
    y: patch.y !== undefined ? snap(patch.y, next.grid) : entity.transform.y,
  };
  const problem = sceneError(next);
  if (problem) throw new Error(problem);
  return next;
}

export function attachBody(scene: SceneDocument, id: string): SceneDocument {
  const next = clone(scene);
  const entity = next.entities.find((item) => item.id === id);
  if (!entity) throw new Error("Nothing is selected.");
  if (entity.components.some((item) => item.type === "body")) return next;
  entity.components.push({ type: "body", dynamic: true, solid: true, vx: 0, vy: 0, gravity: true, layer: 1, mask: 1 });
  return next;
}

export function removeBody(scene: SceneDocument, id: string): SceneDocument {
  const next = clone(scene);
  const entity = next.entities.find((item) => item.id === id);
  if (!entity) throw new Error("Nothing is selected.");
  entity.components = entity.components.filter((item) => item.type !== "body");
  return next;
}

export function attachField(scene: SceneDocument, id: string, type: string): SceneDocument {
  if (!ID.test(type) || type === "sprite" || type === "body") throw new Error("Component type is invalid.");
  const next = clone(scene);
  const entity = next.entities.find((item) => item.id === id);
  if (!entity) throw new Error("Nothing is selected.");
  if (entity.components.some((item) => item.type === "field" && item.name === type)) return next;
  entity.components.push({ type: "field", name: type, values: {} });
  const problem = sceneError(next);
  if (problem) throw new Error(problem);
  return next;
}

export function patchField(scene: SceneDocument, id: string, type: string, key: string, value: string | number | boolean): SceneDocument {
  const next = clone(scene);
  const entity = next.entities.find((item) => item.id === id);
  const component = entity?.components.find((item) => item.type === "field" && item.name === type);
  if (!entity || !component || !("values" in component)) throw new Error("That component is not on the selection.");
  component.values = { ...component.values, [key]: value };
  const problem = sceneError(next);
  if (problem) throw new Error(problem);
  return next;
}

/** Top-most sprite under a canvas pixel. Rotation is ignored. */
export function entityAt(scene: SceneDocument, x: number, y: number): string | undefined {
  const zoom = scene.camera.zoom;
  const sprites = worldSprites(scene);
  for (let index = sprites.length - 1; index >= 0; index -= 1) {
    const sprite = sprites[index];
    const left = (sprite.x - scene.camera.x) * zoom;
    const top = (sprite.y - scene.camera.y) * zoom;
    if (x >= left && y >= top && x < left + sprite.w * zoom && y < top + sprite.h * zoom) return sprite.id;
  }
  return undefined;
}

export function moveCamera(scene: SceneDocument, dx: number, dy: number): SceneDocument {
  const next = clone(scene);
  next.camera = { ...next.camera, x: next.camera.x + dx, y: next.camera.y + dy };
  return next;
}

export function zoomCamera(scene: SceneDocument, factor: number): SceneDocument {
  const next = clone(scene);
  const zoom = Math.min(4, Math.max(0.25, Math.round(next.camera.zoom * factor * 100) / 100));
  next.camera = { ...next.camera, zoom };
  return next;
}

export function toggleGrid(scene: SceneDocument): SceneDocument {
  const next = clone(scene);
  next.grid = next.grid === 0 ? 8 : 0;
  return next;
}

export function importAsset(scene: SceneDocument, asset: { name: string; mime: string; data: string }): SceneDocument {
  const next = clone(scene);
  next.assets.push({ id: nextId(next, "asset"), name: asset.name, mime: asset.mime, data: asset.data });
  const problem = sceneError(next);
  if (problem) throw new Error(problem);
  return next;
}

export function assignAsset(scene: SceneDocument, entityId: string, assetId: string): SceneDocument {
  const next = clone(scene);
  const entity = next.entities.find((item) => item.id === entityId);
  const sprite = entity?.components.find((item) => item.type === "sprite");
  if (!sprite || sprite.type !== "sprite") throw new Error("The selection has no sprite.");
  sprite.asset = assetId;
  const problem = sceneError(next);
  if (problem) throw new Error(problem);
  return next;
}

export type WorldPoint = { id: string; x: number; y: number; w: number; h: number; rotation: number; fill: string; asset?: string };

export function worldSprites(scene: SceneDocument): WorldPoint[] {
  const placed = new Map<string, { x: number; y: number }>();
  const order = [...scene.entities];
  const points: WorldPoint[] = [];
  for (let guard = 0; guard < order.length + 2; guard += 1) {
    let progressed = false;
    for (const entity of order) {
      if (placed.has(entity.id)) continue;
      if (entity.parent && !placed.has(entity.parent)) continue;
      const parent = entity.parent ? placed.get(entity.parent)! : { x: 0, y: 0 };
      placed.set(entity.id, { x: parent.x + entity.transform.x, y: parent.y + entity.transform.y });
      progressed = true;
      const sprite = entity.components.find((item) => item.type === "sprite");
      if (sprite && sprite.type === "sprite") {
        points.push({
          id: entity.id,
          x: parent.x + entity.transform.x,
          y: parent.y + entity.transform.y,
          w: sprite.w * entity.transform.scaleX,
          h: sprite.h * entity.transform.scaleY,
          rotation: entity.transform.rotation,
          fill: sprite.fill,
          asset: sprite.asset,
        });
      }
    }
    if (!progressed) break;
  }
  return points;
}

export function scenePreview(scene: SceneDocument): Frame {
  return {
    width: 420,
    height: 240,
    camera: scene.camera,
    ops: [
      { kind: "fill", color: "#101820", layer: 0 },
      ...worldSprites(scene).map((sprite) => sprite.asset
        ? { kind: "image" as const, asset: sprite.asset, x: sprite.x, y: sprite.y, w: sprite.w, h: sprite.h, layer: 2, rotation: sprite.rotation }
        : { kind: "rect" as const, x: sprite.x, y: sprite.y, w: sprite.w, h: sprite.h, fill: sprite.fill, layer: 2, rotation: sprite.rotation }),
    ],
  };
}

export type SceneHistory = { current: SceneDocument; past: SceneDocument[]; future: SceneDocument[]; selected?: string };

export function historyOf(scene: SceneDocument = emptyScene()): SceneHistory {
  return { current: scene, past: [], future: [] };
}

function remember(history: SceneHistory, next: SceneDocument, selected?: string): SceneHistory {
  return {
    current: next,
    past: [...history.past, history.current].slice(-40),
    future: [],
    selected: selected === undefined ? history.selected : selected,
  };
}

export function editScene(history: SceneHistory, action: string, extra?: { id?: string; field?: string; value?: number | string | boolean | null; component?: string }): SceneHistory {
  const scene = history.current;
  if (action === "undo") {
    const previous = history.past[history.past.length - 1];
    if (!previous) return history;
    return { current: previous, past: history.past.slice(0, -1), future: [scene, ...history.future], selected: history.selected };
  }
  if (action === "redo") {
    const next = history.future[0];
    if (!next) return history;
    return { current: next, past: [...history.past, scene], future: history.future.slice(1), selected: history.selected };
  }
  if (action === "new") return { current: emptyScene(), past: [...history.past, scene].slice(-40), future: [], selected: undefined };
  if (action === "add") {
    const next = addSprite(scene);
    return remember(history, next, next.entities[next.entities.length - 1]?.id);
  }
  if (action === "duplicate" && history.selected) {
    const next = duplicateEntity(scene, history.selected);
    return remember(history, next, next.entities[next.entities.length - 1]?.id);
  }
  if (action === "delete" && history.selected) return remember({ ...history, selected: undefined }, deleteEntity(scene, history.selected), undefined);
  if (action === "select") return { ...history, selected: extra?.id };
  if (action === "body" && history.selected) return remember(history, attachBody(scene, history.selected));
  if (action === "unbody" && history.selected) return remember(history, removeBody(scene, history.selected));
  if (action === "component" && history.selected && extra?.component) return remember(history, attachField(scene, history.selected, extra.component));
  if (action === "component-field" && history.selected && extra?.component && extra.field && (typeof extra.value === "number" || typeof extra.value === "string" || typeof extra.value === "boolean")) {
    return remember(history, patchField(scene, history.selected, extra.component, extra.field, extra.value));
  }
  if (action === "grid") return remember(history, toggleGrid(scene));
  if (action === "camera-left") return remember(history, moveCamera(scene, -16, 0));
  if (action === "camera-right") return remember(history, moveCamera(scene, 16, 0));
  if (action === "camera-up") return remember(history, moveCamera(scene, 0, -16));
  if (action === "camera-down") return remember(history, moveCamera(scene, 0, 16));
  if (action === "zoom-in") return remember(history, zoomCamera(scene, 1.25));
  if (action === "zoom-out") return remember(history, zoomCamera(scene, 0.8));
  if (action === "parent" && history.selected) return remember(history, setParent(scene, history.selected, extra?.value ? String(extra.value) : null));
  if (action === "transform" && history.selected && extra?.field && typeof extra.value === "number") {
    return remember(history, patchTransform(scene, history.selected, { [extra.field]: extra.value }));
  }
  if (action === "asset" && extra && typeof extra.value === "string") {
    const [name, mime, data] = extra.value.split("|");
    if (!name || !mime || !data) throw new Error("Asset import is incomplete.");
    return remember(history, importAsset(scene, { name, mime, data }));
  }
  if (action === "use-asset" && history.selected && extra?.id) return remember(history, assignAsset(scene, history.selected, extra.id));
  throw new Error("Scene action is unknown.");
}
