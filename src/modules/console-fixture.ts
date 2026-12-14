import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { removeOwnedTree } from "../packages/owned-tree.ts";

/** Owns only a test's private directory and one loopback server. */
export function consoleFixture(t: Pick<TestContext, "after">, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  let server: Server | undefined;
  // A failed earlier after hook can prevent later hooks from running. Close
  // (including the console's session drain) before deleting the private store.
  t.after(async () => {
    const active = server;
    if (active?.listening) {
      await new Promise<void>((resolve, reject) => {
        active.close((error) => error ? reject(error) : resolve());
      });
    }
    removeOwnedTree(root);
  });
  return {
    root,
    async listen(next: Server): Promise<void> {
      if (server) throw new Error("Console fixture already has a server.");
      server = next;
      await new Promise<void>((resolve, reject) => {
        next.once("error", reject);
        next.listen(0, "127.0.0.1", () => {
          next.off("error", reject);
          resolve();
        });
      });
    },
  };
}
