import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { SaveDocument } from "../foundations/save.ts";
import type { PermanentStatefulCheckpoint } from "./locked-replacement.ts";
import type { ProjectActivationModuleIdentity } from "./project-activation.ts";

const PREFIX = ".cgp-cutover-";
const LIMIT = 1024 * 1024;
export const MAX_CUTOVER_SEQUENCE = 64;
export type CutoverJournalRecord = {
  sequence: number;
  modules: readonly ProjectActivationModuleIdentity[];
  slotId: string;
  checkpoint: PermanentStatefulCheckpoint;
  document: SaveDocument;
};
type Envelope = { kind: "cgp-cutover/1"; previous: string | null; body: CutoverJournalRecord };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function syncDirectory(path: string) {
  // Windows does not offer a portable directory fsync through Node.
  // No power-loss durability claim for directory entries on that platform.
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function createCutoverJournal(store: string) {
  const directory = mkdtempSync(join(store, PREFIX));
  syncDirectory(store);
  let sequence = 0;
  let previous: string | null = null;
  return {
    id: basename(directory),
    append(body: CutoverJournalRecord) {
      if (sequence > MAX_CUTOVER_SEQUENCE || body.sequence !== sequence || body.checkpoint.sequence !== sequence) throw Error("Checkpoint sequence differs.");
      const envelope: Envelope = { kind: "cgp-cutover/1", previous, body };
      const text = JSON.stringify(envelope);
      const hash = digest(text);
      const bytes = Buffer.from(hash + "\n" + text, "utf8");
      if (bytes.length > LIMIT) throw Error("Checkpoint exceeds journal budget.");
      // No overwrite or deletion. A partial final file is a refusal, not
      // authorization to silently restore an earlier acknowledged sequence.
      const fd = openSync(join(directory, sequence + ".json"), "wx", 0o600);
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      syncDirectory(directory);
      previous = hash;
      sequence++;
    },
  };
}

export function readCutoverJournal(store: string, id: string, expectedSequence: number): CutoverJournalRecord {
  if (!/^\.cgp-cutover-[a-zA-Z0-9]{6}$/.test(id) || !Number.isSafeInteger(expectedSequence) ||
      expectedSequence < 0 || expectedSequence > MAX_CUTOVER_SEQUENCE) throw Error("Invalid recovery journal identity or sequence.");
  const directory = join(store, id);
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Recovery journal is not an owned directory.");
  const names = readdirSync(directory).sort();
  const expected = Array.from({ length: expectedSequence + 1 }, (_, i) => i + ".json").sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) throw Error("Recovery journal is stale or incomplete.");
  let previous: string | null = null;
  let last: CutoverJournalRecord | undefined;
  for (let sequence = 0; sequence <= expectedSequence; sequence++) {
    const path = join(directory, sequence + ".json");
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT) throw Error("Invalid recovery checkpoint file.");
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let text: string;
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw Error("Recovery file changed.");
      text = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
    if (Buffer.byteLength(text) !== stat.size || text[64] !== "\n") throw Error("Recovery checkpoint size differs.");
    const hash = text.slice(0, 64);
    const json = text.slice(65);
    if (digest(json) !== hash) throw Error("Recovery checkpoint digest differs.");
    const envelope = JSON.parse(json) as Envelope;
    const body = envelope.body;
    if (envelope.kind !== "cgp-cutover/1" || envelope.previous !== previous || body.sequence !== sequence ||
        body.checkpoint.sequence !== sequence || !Array.isArray(body.modules) || !Array.isArray(body.document.slices) ||
        (last && (JSON.stringify(body.modules) !== JSON.stringify(last.modules) || body.slotId !== last.slotId ||
          JSON.stringify(body.checkpoint.release) !== JSON.stringify(last.checkpoint.release) ||
          body.checkpoint.target.moduleId !== last.checkpoint.target.moduleId))) throw Error("Recovery checkpoint chain differs.");
    previous = hash;
    last = body;
  }
  if (JSON.stringify(readdirSync(directory).sort()) !== JSON.stringify(expected)) throw Error("Recovery journal changed.");
  return last!;
}
