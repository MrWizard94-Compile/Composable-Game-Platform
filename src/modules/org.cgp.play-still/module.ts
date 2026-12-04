import type { ModuleImplementation } from "../../foundations/host.ts";
import { stepStill } from "../play-rules.ts";

export const implementation: ModuleImplementation = {
  register(ctx) {
    ctx.contribute("play.motion", {
      id: "still",
      payload: { motion: "still" },
    });
    ctx.contribute("sim.systems", { id: "still", order: 15, payload: stepStill });
  },
};
