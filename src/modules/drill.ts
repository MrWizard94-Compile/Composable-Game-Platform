import type { CompositionResult } from "../foundations/host.ts";
import { DRILL_START } from "./drill-rules.ts";
import { seedSimulation } from "./sim.ts";

/** Seeds Gate Drill. The ledger sorts ids. Nothing here advances a tick. */
export async function seedDrill(
  result: CompositionResult,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (const entity of DRILL_START) {
    const seeded = await seedSimulation(result, entity);
    if (!seeded.ok) return seeded;
  }
  return { ok: true };
}
