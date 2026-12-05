import type { ModuleImplementation } from "../../foundations/host.ts";

const TONES: Record<string, { hz: number; ms: number }> = {
  step: { hz: 440, ms: 70 },
  bump: { hz: 130, ms: 90 },
  collect: { hz: 660, ms: 120 },
  win: { hz: 880, ms: 280 },
  lose: { hz: 90, ms: 320 },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function payload(input: unknown) {
  const cue = asRecord(input)?.cue;
  if (typeof cue !== "string" || !Object.hasOwn(TONES, cue)) throw new Error("Lantern tone cue is unknown.");
  const tone = TONES[cue];
  if (!tone) throw new Error("Lantern tone cue is unknown.");
  return { cue, hz: tone.hz, ms: tone.ms };
}

export const implementation: ModuleImplementation = {
  register(ctx) {
    ctx.contribute("play.tone", { id: "tone", payload });
    ctx.contribute("runtime.tone", { id: "tone", payload });
  },
};
