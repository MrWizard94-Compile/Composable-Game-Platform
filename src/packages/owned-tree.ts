/**
 * Deletes a directory this process owns.
 * It does not follow symbolic links, and it does not chmod another user's files.
 * Package snapshots stay immutable until their owner thaws that one tree.
 */
import { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const MAX_DEPTH = 32;
const MAX_ENTRIES = 10000;

export function removeOwnedTree(directory: string): void {
  let rootInfo;
  try {
    rootInfo = lstatSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (rootInfo.isSymbolicLink()) throw new Error("Refusing to remove a symlink.");
  if (!rootInfo.isDirectory()) throw new Error("Refusing to remove a file that is not a directory.");
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && rootInfo.uid !== uid) throw new Error("Refusing to remove a directory owned by another user.");
  let seen = 0;
  const walk = (current: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new Error("Temporary tree is too deep.");
    chmodSync(current, 0o755);
    for (const name of readdirSync(current)) {
      seen += 1;
      if (seen > MAX_ENTRIES) throw new Error("Temporary tree is too large.");
      const path = join(current, name);
      const info = lstatSync(path);
      if (uid !== undefined && info.uid !== uid) throw new Error("Refusing to change a file owned by another user.");
      if (info.isSymbolicLink()) {
        unlinkSync(path);
        continue;
      }
      if (info.isDirectory()) {
        walk(path, depth + 1);
        rmdirSync(path);
        continue;
      }
      if (!info.isFile()) throw new Error("Refusing to remove a special filesystem entry.");
      chmodSync(path, 0o644);
      unlinkSync(path);
    }
  };
  walk(directory, 0);
  rmdirSync(directory);
}
