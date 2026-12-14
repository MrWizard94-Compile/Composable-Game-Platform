import type { CompositionResult } from "./host.ts";

export type ImpactEdge = {
  from: string;
  to: string;
  kind: "capability" | "slot" | "slot-owner-review";
  ref: string;
};

export type ModuleImpactReport = {
  /** Host composition fingerprint, not a package digest or security proof. */
  fingerprint: string;
  changed: string[];
  /** Transitive consumers of the changed modules (excluding the changed modules). */
  downstream: string[];
  /** Changed modules and conservative slot-owner/downstream review closure. */
  reviewRequired: string[];
  /** No path in this declared graph; not evidence of runtime independence. */
  outsideDeclaredImpact: string[];
  /** Declared edges and conservative reverse slot edges within the review closure. */
  reasons: ImpactEdge[];
};

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function closure(seeds: readonly string[], edges: readonly ImpactEdge[]): Set<string> {
  const adjacent = new Map<string, string[]>();
  for (const edge of edges) {
    const targets = adjacent.get(edge.from) ?? [];
    targets.push(edge.to);
    adjacent.set(edge.from, targets);
  }
  const seen = new Set(seeds);
  const pending = [...seen];
  for (let i = 0; i < pending.length; i += 1) {
    for (const target of adjacent.get(pending[i]!) ?? []) {
      if (seen.has(target)) continue;
      seen.add(target);
      pending.push(target);
    }
  }
  return seen;
}

/**
 * Analyze declared dependency impact without invoking a hook or touching state.
 * Slot contributions can alter their owner's behavior, so review also follows
 * reverse slot edges and then their downstream consumers. The Foundations-owned
 * registry is not a module dependency. This is advisory, not replacement approval.
 * Accept only a clean, active host-produced result, not external JSON.
 */
export function analyzeModuleImpact(
  result: CompositionResult,
  changedIds: readonly string[],
): ModuleImpactReport {
  if (!result.ok || !result.runtimeActive || result.quiesced) {
    throw new Error("Impact analysis requires a clean, active composition.");
  }
  const ids = new Set(result.modules.map((row) => row.moduleId));
  if (ids.size !== result.modules.length || result.modules.some((row) => row.status !== "active")) {
    throw new Error("Impact analysis requires unique active modules.");
  }
  if (!Array.isArray(changedIds) || changedIds.length === 0 || changedIds.some((id) => typeof id !== "string" || !ids.has(id))) {
    throw new Error("Impact analysis requires known changed module ids.");
  }
  const changed = [...new Set(changedIds)].sort(cmp);
  const forward: ImpactEdge[] = [];
  const reverse: ImpactEdge[] = [];
  for (const dependency of result.dependencies) {
    const { providerId, dependentId, kind, ref } = dependency;
    if (!ids.has(providerId) || !ids.has(dependentId) || (kind !== "capability" && kind !== "slot")) {
      throw new Error("Impact analysis requires a resolved dependency graph.");
    }
    forward.push({ from: providerId, to: dependentId, kind, ref });
    if (kind === "slot") {
      reverse.push({ from: dependentId, to: providerId, kind: "slot-owner-review", ref });
    }
  }
  const downstream = closure(changed, forward);
  const allEdges = [...forward, ...reverse];
  const review = closure(changed, allEdges);
  const changedSet = new Set(changed);
  const reasons = new Map<string, ImpactEdge>();
  for (const edge of allEdges) {
    if (review.has(edge.from) && review.has(edge.to)) {
      reasons.set(JSON.stringify([edge.from, edge.to, edge.kind, edge.ref]), edge);
    }
  }
  return {
    fingerprint: result.fingerprint,
    changed,
    downstream: [...downstream].filter((id) => !changedSet.has(id)).sort(cmp),
    reviewRequired: [...review].sort(cmp),
    outsideDeclaredImpact: [...ids].filter((id) => !review.has(id)).sort(cmp),
    reasons: [...reasons.entries()].sort(([a], [b]) => cmp(a, b)).map(([, edge]) => edge),
  };
}
