import type { ModuleImplementation } from "../../foundations/host.ts";

const TONES: Record<string, { hz: number; ms: number }> = {
  step: { hz: 523, ms: 60 },
  bump: { hz: 98, ms: 80 },
  win: { hz: 784, ms: 240 },
  lose: { hz: 70, ms: 280 },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function payload(input: unknown) {
  const cue = asRecord(input)?.cue;
  if (typeof cue !== "string" || !Object.hasOwn(TONES, cue)) throw new Error("Presentation tone cue is unknown.");
  const tone = TONES[cue];
  if (!tone) throw new Error("Presentation tone cue is unknown.");
  return { cue, hz: tone.hz, ms: tone.ms };
}

export const implementation: ModuleImplementation = {
  register(ctx) {
    ctx.contribute("present.tone", { id: "present-tone", payload });
    ctx.contribute("runtime.tone", { id: "tone", payload });
  },
};
