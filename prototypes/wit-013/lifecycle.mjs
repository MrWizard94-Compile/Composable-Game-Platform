/** A deadline fails the caller; it does not cancel the underlying operation. */
export async function bounded(label, operation, milliseconds = 15000) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${milliseconds} ms`)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Listen on loopback and propagate startup failures instead of waiting forever. */
export async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server.address().port;
}

/** Browser first, then stop accepting HTTP and destroy outstanding connections.
 * Attempt both even if one fails. These prototype servers have no upgrade route.
 * CI's enclosing step deadline covers operations that cannot be interrupted here.
 */
export async function closeBrowserServer(browser, server, milliseconds = 15000) {
  const failures = [];
  if (browser) {
    try {
      await bounded("browser close", () => browser.close(), milliseconds);
    } catch (error) { failures.push(error); }
  }
  if (server) {
    try {
      await bounded("HTTP server close", () => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      }), milliseconds);
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "WIT browser/server cleanup failed");
}
