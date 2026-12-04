import type { ModuleImplementation } from "../../foundations/host.ts";
import { stepDrill, stepDrillHold } from "../drill-rules.ts";

export const implementation: ModuleImplementation = {
  register(ctx) {
    ctx.contribute("sim.systems", { id: "runner", order: 10, payload: stepDrill });
    ctx.contribute("sim.systems", { id: "drill-hold", order: 35, payload: stepDrillHold });
  },
};
