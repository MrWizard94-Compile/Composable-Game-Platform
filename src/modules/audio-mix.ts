/**
 * Mixer levels for one composition. This file does not open an audio device.
 * Gain is linear, 0 through 1. A channel past its voice cap is refused.
 */

export type MixChannel = { gain: number; loop: boolean; voices: number; cap: number };
export type MixBus = { master: number; paused: boolean; channels: Record<string, MixChannel> };

const GAIN = (value: number) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

export function mixError(bus: MixBus): string | undefined {
  if (!bus || typeof bus !== "object" || !GAIN(bus.master) || typeof bus.paused !== "boolean") return "Mixer master is invalid.";
  const names = Object.keys(bus.channels);
  if (names.length > 8) return "Too many mixer channels.";
  for (const name of names) {
    if (!/^[a-z][a-z0-9-]{0,16}$/.test(name)) return "Mixer channel name is invalid.";
    const channel = bus.channels[name];
    if (!channel || !GAIN(channel.gain) || typeof channel.loop !== "boolean") return "Mixer channel is invalid.";
    if (!Number.isSafeInteger(channel.voices) || channel.voices < 0 || channel.voices > channel.cap) return "Mixer voice count is invalid.";
    if (!Number.isSafeInteger(channel.cap) || channel.cap < 1 || channel.cap > 8) return "Mixer voice cap is invalid.";
  }
  return undefined;
}

export function emptyMix(): MixBus {
  return {
    master: 1,
    paused: false,
    channels: {
      master: { gain: 1, loop: false, voices: 0, cap: 4 },
      music: { gain: 1, loop: true, voices: 0, cap: 1 },
      sfx: { gain: 1, loop: false, voices: 0, cap: 4 },
    },
  };
}

/** Linear gain heard for one voice. Paused buses are silent. Missing channels are silent. */
export function audibleGain(bus: MixBus, channel: string, sourceGain: number): number {
  const problem = mixError(bus);
  if (problem) throw new Error(problem);
  if (!GAIN(sourceGain)) throw new Error("Source gain is invalid.");
  if (bus.paused) return 0;
  const row = bus.channels[channel];
  if (!row) return 0;
  return bus.master * row.gain * sourceGain;
}

export function startVoice(bus: MixBus, channel: string): { bus: MixBus; accepted: boolean } {
  const problem = mixError(bus);
  if (problem) throw new Error(problem);
  const row = bus.channels[channel];
  if (!row || row.voices >= row.cap) return { bus, accepted: false };
  return {
    accepted: true,
    bus: { ...bus, channels: { ...bus.channels, [channel]: { ...row, voices: row.voices + 1 } } },
  };
}

export function stopVoices(bus: MixBus, channel: string): MixBus {
  const problem = mixError(bus);
  if (problem) throw new Error(problem);
  const row = bus.channels[channel];
  if (!row) return bus;
  return { ...bus, channels: { ...bus.channels, [channel]: { ...row, voices: 0 } } };
}

export function releaseVoice(bus: MixBus, channel: string): MixBus {
  const problem = mixError(bus);
  if (problem) throw new Error(problem);
  const row = bus.channels[channel];
  if (!row || row.voices === 0) return bus;
  return { ...bus, channels: { ...bus.channels, [channel]: { ...row, voices: row.voices - 1 } } };
}

export function setPaused(bus: MixBus, paused: boolean): MixBus {
  const problem = mixError(bus);
  if (problem) throw new Error(problem);
  return { ...bus, paused };
}

