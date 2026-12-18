/** Read-only playback of up to 128 [key:u8, value:u16le] frames.
 * The supplied terminal projection is a consistency check, not authentication.
 * Only an exact match admits the timeline. No module hooks or workers run.
 */
export type EventRevision = Readonly<{
  index: number;
  key: number;
  previous: number | null;
  value: number;
}>;

export function replayLatest(events: Uint8Array, terminal: Uint8Array): readonly EventRevision[] {
  return replay(events, terminal, 1);
}

/** In status 02 only, value 65535 is a deletion. History retains the raw
 * marker, but the next write sees no prior value. */
export function replayLive(events: Uint8Array, terminal: Uint8Array): readonly EventRevision[] {
  return replay(events, terminal, 2);
}

function replay(events: Uint8Array, terminal: Uint8Array, status: 1 | 2): readonly EventRevision[] {
  if (!(events instanceof Uint8Array) || events.length > 384 || events.length % 3 !== 0)
    throw new Error("Invalid event framing");
  if (!(terminal instanceof Uint8Array) || terminal[0] !== status || terminal.length > 385)
    throw new Error("Invalid projection status or size");
  const current = new Map<number, number>();
  const timeline: EventRevision[] = [];
  for (let offset = 0; offset < events.length; offset += 3) {
    const key = events[offset];
    const value = events[offset + 1] + 256 * events[offset + 2];
    timeline.push(Object.freeze({ index: offset / 3, key, previous: current.get(key) ?? null, value }));
    current.delete(key);
    if (status === 1 || value !== 65535) current.set(key, value);
  }
  if (terminal.length !== 1 + 3 * current.size) throw new Error("Incomplete projection");
  let offset = 1;
  for (const [key, value] of current) {
    if (terminal[offset] !== key || terminal[offset + 1] + 256 * terminal[offset + 2] !== value)
      throw new Error("Projection mismatch");
    offset += 3;
  }
  return Object.freeze(timeline);
}

/** Check every logical frame against its delivery ordinal before projecting.
 * Status 03 prefixes the canonical history. The terminal uses live status 02.
 * Callers must authenticate the producer and expected batch separately.
 */
export function replayOrdered(packet: Uint8Array, history: Uint8Array,
                              terminal: Uint8Array): readonly EventRevision[] {
  if (!(packet instanceof Uint8Array) || !packet.length || packet[0] > 128 ||
      packet.length !== 1 + packet[0] * 4) throw new Error("Invalid delivery shape");
  if (!(history instanceof Uint8Array) || history[0] !== 3 ||
      history.length !== 1 + packet[0] * 3) throw new Error("Invalid ordered history");
  const seen = new Set<number>();
  for (let offset = 1; offset < packet.length; offset += 4) {
    const ordinal = packet[offset];
    if (ordinal >= packet[0] || seen.has(ordinal)) throw new Error("Invalid delivery ordinal");
    seen.add(ordinal);
    for (let i = 1; i <= 3; i++) {
      if (packet[offset + i] !== history[3 * ordinal + i]) throw new Error("History mismatch");
    }
  }
  return replayLive(history.subarray(1), terminal);
}
