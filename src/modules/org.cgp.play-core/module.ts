import type { ModuleImplementation } from "../../foundations/host.ts";

export const implementation: ModuleImplementation = {
  register(ctx) {
    ctx.contribute("platform.systems", {
      id: "play",
      payload: { systemId: "play", label: "Lantern Court" },
    });
  },
};
