/**
 * Bounded 2D axis-aligned physics. Foundations do not import this file.
 * Scope: one explicit step, no rotation, no continuous collision, no forces
 * except the velocity the caller already stored. Overlap with a static solid
 * pushes a dynamic body out along the smaller axis. A non-solid body is a
 * trigger and does not push.
 */

export type Aabb = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  vx: number;
  vy: number;
  solid: boolean;
  fixed: boolean;
};

export type AabbHit = { mover: string; other: string; trigger: boolean };

export type AabbStep = { bodies: Aabb[]; hits: AabbHit[] };

function finite(value: number): boolean {
  return Number.isFinite(value);
}

export function aabbError(bodies: readonly Aabb[]): string | undefined {
  if (bodies.length > 64) return "Too many bodies.";
  const ids = new Set<string>();
  for (const body of bodies) {
    if (!body.id || ids.has(body.id)) return "Body ids must be unique.";
    ids.add(body.id);
    if (![body.x, body.y, body.w, body.h, body.vx, body.vy].every(finite)) return "Body numbers must be finite.";
    if (body.w <= 0 || body.h <= 0 || body.w > 10000 || body.h > 10000) return "Body size is out of range.";
  }
  return undefined;
}

function overlaps(a: Aabb, b: Aabb): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function separate(mover: Aabb, fixed: Aabb): void {
  const left = mover.x + mover.w - fixed.x;
  const right = fixed.x + fixed.w - mover.x;
  const up = mover.y + mover.h - fixed.y;
  const down = fixed.y + fixed.h - mover.y;
  const xPen = Math.min(left, right);
  const yPen = Math.min(up, down);
  if (xPen < yPen) mover.x += left < right ? -left : right;
  else mover.y += up < down ? -up : down;
}

/** `dt` must be exactly 1. This build does not substep. */
export function stepAabb(bodies: readonly Aabb[], dt: number): AabbStep {
  const problem = aabbError(bodies);
  if (problem) throw new Error(problem);
  if (dt !== 1) throw new Error("This physics step only accepts dt 1.");
  const next = bodies.map((body) => ({ ...body }));
  for (const body of next) {
    if (body.fixed) continue;
    body.x += body.vx;
    body.y += body.vy;
  }
  const hits: AabbHit[] = [];
  for (const mover of next) {
    if (mover.fixed) continue;
    for (const other of next) {
      if (other === mover || !overlaps(mover, other)) continue;
      if (other.solid && other.fixed) separate(mover, other);
      hits.push({ mover: mover.id, other: other.id, trigger: !other.solid });
    }
  }
  return { bodies: next, hits };
}

export type WorldBody = Aabb & {
  ax?: number;
  ay?: number;
  gravity?: boolean;
  layer?: number;
  mask?: number;
};

export type WorldStep = { bodies: WorldBody[]; hits: AabbHit[]; gravityY: number };

function pairCollides(mover: WorldBody, other: WorldBody): boolean {
  const moverMask = mover.mask ?? 1;
  const otherLayer = other.layer ?? 1;
  const otherMask = other.mask ?? 1;
  const moverLayer = mover.layer ?? 1;
  return (moverMask & otherLayer) !== 0 && (otherMask & moverLayer) !== 0;
}

/**
 * One fixed step. `dt` must be 1. Gravity is pixels per step, not metres.
 * No rotation and no continuous collision. A stalled caller must not pretend
 * skipped steps ran.
 */
export function stepWorld(bodies: readonly WorldBody[], dt: number, gravityY = 0): WorldStep {
  const problem = aabbError(bodies);
  if (problem) throw new Error(problem);
  if (dt !== 1) throw new Error("This physics step only accepts dt 1.");
  if (!Number.isFinite(gravityY) || Math.abs(gravityY) > 64) throw new Error("Gravity is out of range.");
  const next: WorldBody[] = bodies.map((body) => {
    const copy = { ...body };
    if (!copy.fixed) {
      copy.vx += copy.ax ?? 0;
      copy.vy += (copy.ay ?? 0) + (copy.gravity === false ? 0 : gravityY);
      copy.x += copy.vx;
      copy.y += copy.vy;
    }
    return copy;
  });
  const hits: AabbHit[] = [];
  for (const mover of next) {
    if (mover.fixed) continue;
    for (const other of next) {
      if (other === mover || !overlaps(mover, other) || !pairCollides(mover, other)) continue;
      if (other.solid && other.fixed) separate(mover, other);
      hits.push({ mover: mover.id, other: other.id, trigger: !other.solid });
    }
  }
  return { bodies: next, hits, gravityY };
}

