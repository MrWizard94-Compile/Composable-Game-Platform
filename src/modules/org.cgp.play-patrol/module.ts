import type { ModuleImplementation } from "../../foundations/host.ts";
import { stepPatrol } from "../play-rules.ts";

export const implementation: ModuleImplementation = {
  register(ctx) {
    ctx.contribute("play.motion", {
      id: "patrol",
      payload: { motion: "patrol" },
    });
    ctx.contribute("sim.systems", { id: "patrol", order: 15, payload: stepPatrol });
  },
};
