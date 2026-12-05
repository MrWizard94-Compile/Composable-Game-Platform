# Runtime slots

These contracts live outside Foundations. `org.cgp.runtime-shell` owns the slots and does not know a game. A studio that finds a slot with status `ok` and at least one contributor may call it. Two service providers are ambiguous. The host does not pick one.

| Slot | Mutates | Meaning |
| --- | --- | --- |
| `runtime.seed` | yes | Reset. `entities` asks the studio to seed the simulation ledger. No `entities` means the module keeps its own state. |
| `runtime.bindings` | no | Action ids, labels, and a default keyboard map. |
| `runtime.act` | yes | One action. A `sim` object is a ledger step the studio must commit. Without `sim`, the module already applied the action. |
| `runtime.observe` | no | Cue for a committed ledger step. |
| `runtime.frame` | no | Draw list. See `src/modules/frame.ts`. |
| `runtime.status` | no | Phase text, detail line, terminal flag, title. |
| `runtime.tone` | no | `{hz, ms}` or `{pcm, sampleRate, gain}`. |
| `runtime.clock` | no | `manual` or `fixed`. The studio does not start a timer unless the operator resumes a fixed clock. |
| `runtime.assets` | no | Package-owned names. Bytes are not a studio cache. |
| `runtime.panel` | no | Plain-text lines. Not HTML. |

Foundations still have no implicit tick. The shipped games use `manual`. Fixed-step code exists and is unit-tested. The browser did not run a live interval.

## What this is not

The frame painter draws fills, rectangles, and discs with a camera, layers, optional rotation, and visibility. It is not a production renderer. There is no scene editor, sprite atlas, material system, or 3D. Physics is one explicit AABB step at `dt = 1`, with separation along the smaller axis and no rotation or continuous collision. Audio is one oscillator or one buffer. There is no mixer graph or spatial bus. Input is keyboard and on-screen buttons. A gamepad is not implemented.

## Stored execution

Bundled catalog code is this console's own build. It does not use the stored-byte gate.

A stored session is `pending` until `POST /api/project/session/authorize` with `trust: "trusted-development"`. Artifact and resource GET return 403 before that. The page says this is trusted development execution and not a sandbox. After authorization, JavaScript is imported from a blob in the page origin. That is trusted in-process code. A worker is not a sandbox. There is no untrusted JavaScript execution path.

`GET /api/project/session/resource` serves one exact relative path from that module's snapshotted files. `..`, backslashes, and absolute paths are refused. This is not the Wasm `resource_read` ABI. Browser guests still cannot `resource_read`. Node `activateProject` is unchanged.

## Sessions

Release keeps the session id until the lease release returns. A missing lease file is success. A throw leaves the session in `release-failed` so the same id can be retried. A second release while one is in flight does not unlink twice. Server close drains leases. `pagehide` beacons the id, and the next page load releases that same id from `sessionStorage`. Stale leases are not reclaimed automatically.

## Worker startup

`wasm-isolate` waits up to 15 seconds for the worker to mark `executing`. That wait is process startup. It is not added to hook budgets. After the mark, guest instantiation and every later call still use `maxHookMs`, and that time is hook time. A looping start function is stopped by `maxHookMs`. A green retry is not evidence that a previous timeout was fixed.
