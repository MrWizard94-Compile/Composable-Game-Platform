import type { ModuleImplementation } from "../../foundations/host.ts";
import { stepBounds, stepHold, stepPlayer } from "../play-rules.ts";

export const implementation: ModuleImplementation = {
  register(ctx) {
    ctx.contribute("sim.systems", { id: "player", order: 10, payload: stepPlayer });
    ctx.contribute("sim.systems", { id: "bounds", order: 30, payload: stepBounds });
    ctx.contribute("sim.systems", { id: "hold", order: 35, payload: stepHold });
  },
};
