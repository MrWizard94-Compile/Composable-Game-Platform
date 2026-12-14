import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import test from "node:test";
import { bounded, closeBrowserServer, listen } from "./lifecycle.mjs";

async function heldRequest() {
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const server = createServer((_request, response) => {
    response.writeHead(200);
    response.write("held");
    entered();
  });
  const port = await listen(server);
  const client = request({ hostname: "127.0.0.1", port }, response => {
    response.on("error", () => {});
    response.resume();
  });
  client.on("error", () => {});
  client.end();
  await ready;
  return { server, client };
}

test("browser closes before HTTP server, even with an active response", { timeout: 3000 }, async () => {
  const { server, client } = await heldRequest();
  try {
    let closed = false;
    const browser = { async close() { assert.equal(server.listening, true); closed = true; } };
    await closeBrowserServer(browser, server, 500);
    assert.equal(closed, true);
    assert.equal(server.listening, false);
  } finally { client.destroy(); server.closeAllConnections(); server.close(); }
});

test("a stuck browser close fails but does not strand the server", { timeout: 3000 }, async () => {
  const { server, client } = await heldRequest();
  try {
    await assert.rejects(closeBrowserServer({ close: () => new Promise(() => {}) }, server, 25), error => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.errors[0].message, /browser close exceeded/);
      return true;
    });
    assert.equal(server.listening, false);
  } finally { client.destroy(); server.closeAllConnections(); server.close(); }
});

test("a rejected browser close is not converted to a passing cleanup", async () => {
  const server = createServer();
  await listen(server);
  try {
    await assert.rejects(closeBrowserServer({ async close() { throw Error("close failed"); } }, server), error => {
      assert.match(error.errors[0].message, /close failed/);
      return true;
    });
    assert.equal(server.listening, false);
  } finally { server.close(); }
});

test("a deadline fails an unresolved promise and preserves normal outcomes", async () => {
  await assert.rejects(bounded("pending probe", () => new Promise(() => {}), 25), /pending probe exceeded/);
  assert.equal(await bounded("ready", () => 42), 42);
  await assert.rejects(bounded("error", () => { throw Error("original failure"); }), /original failure/);
});
