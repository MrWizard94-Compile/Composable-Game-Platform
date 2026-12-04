import type { CompositionResult } from "../foundations/host.ts";
import { LANTERN_START } from "./play-rules.ts";
import { seedSimulation } from "./sim.ts";

/** Seeds the reference court. The ledger sorts ids. Nothing here advances a tick. */
export async function seedLantern(
  result: CompositionResult,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (const entity of LANTERN_START) {
    const seeded = await seedSimulation(result, entity);
    if (!seeded.ok) return seeded;
  }
  return { ok: true };
}
