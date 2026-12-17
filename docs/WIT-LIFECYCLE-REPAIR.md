# WIT prototype lifecycle correction

Candidate base: `e866cc97c0323f827bf634b0d9a2885329ffd889`.

## Observed evidence

Cancelled run [49260379601](https://github.com/MrWizard94-Compile/Composable-Modularized-Software-Platform/actions/runs/49260379601), job 151552557478, completed its build at 10:04:49 UTC and printed a passing conformance report at 10:05:21 UTC for Wasmtime, Node JCO, Chromium and Firefox. No async report followed. Cancellation at 10:51:04 UTC terminated npm, shell, Node and chrome-headless-shell processes. The previous main run completed the combined step in about 270 seconds. This is a stall in the async stage, not R3's regression suite (367/367 and focused 14/14 passed).

The async runner awaited HTTP server closure before closing Chromium. An outstanding response can prevent server.close from settling, leaving the browser open. Other browser runners attempted server cleanup only after successful browser.close, and server startup lacked an error rejection. These are concrete lifecycle defects, not definitive attribution of the precise cancelled operation; no trace inside that operation was recorded.

## Repair

Use one tested prototype-local cleanup helper in async, conformance and measurement runners. Close the browser first, then close HTTP and destroy outstanding connections; attempt both and fail on any cleanup error. Bound browser close, server close, page creation/result retrieval, Node async instantiation/tick/idle/stop and async command execution. Stop an obtained Node instance in finally even after failure. Emit phase markers. Separate the same build, required Chromium/Firefox conformance, async probe and measurement operations into bounded CI steps; add a 45-minute whole-job ceiling. Local npm test retains all original operations plus lifecycle regression. No force-success, altered JSPI expectation, skipped conformance or weakened assertion.

## Local evidence and limitations

Exact lifecycle helper and tests executed on Node 22.16.0: 4 passed, zero failures/cancellations/skips; exited normally in 0.28 seconds. Real loopback HTTP response deliberately remains open; fake browser tests demonstrate close ordering and that timeout/rejection still releases the HTTP listener. The deadline test also checks normal success and error propagation. This is a targeted reproduction of the cleanup mechanism, not a local Chromium/WIT replay. A deadline rejects the caller; it cannot cancel arbitrary underlying operations. The enclosing CI timeout remains necessary. Full pinned-tool/browser tests are pending; local Git DNS is unavailable.

Constitution canonical v7.18.0 (0b9c52ee9026bee33aa4a01c5e61c6c2723455d6); installed mirrors unverified. Keeper proposal: require ordered browser/server teardown and bounded, separately observable CI phases wherever a browser-backed probe owns a listener. Do not declare a hung workflow fixed until fresh exact-revision checks pass.
