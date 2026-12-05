import type { ModuleImplementation } from "../../foundations/host.ts";

/** Slot owner only. Games contribute. This module does not register a provider. */
export const implementation: ModuleImplementation = {
  register() {},
};
