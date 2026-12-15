# ADR 0030 — Scoped state-changing candidate trial

Status: staging candidate, not yet qualified. Integrated source base `da3aea0370e470a5dabb9e80f8c4921e8088a4af`. Constitution frozen source 0b9c52ee9026bee33aa4a01c5e61c6c2723455d6.

## Contract

R7 first state-changing execution uses the exact-lock closed-Wasm adapter, same-schema changed target, drained pinned source and disposable private candidate. Separate `rehearseStatefulHandoff` accepts one declared mutating service provided solely by the replacement module, with a declared save slice, and 1–16 strict bounded JSON cases (256 KiB combined). Each specifies input, independent output and independent expected target payload; each expected transition must differ from its preceding target payload. Freeze before admission. Reuse scoped import and full candidate baseline verification. Require the same source checkpoint and contract authority before and after every call; verify every candidate slice after each call against the target oracle and the unchanged other slice witnesses. Reject wrong route, schema, output, state or authority. No calls to the source target. No retries or fallback. Candidate retirement and lease/resource verification precede reporting, with the original fence still caller-owned. A matching result returns the independently specified, observed-equal final target slice, not a commit token or live candidate handle.

## Evidence

Real Wasm counter fixture increments 7 to 8 to 9; independent source service remains at 19 and source target remains fenced. Check plan copying, wrong route, nonmutating behavior, correct output/wrong state, unchanged oracle, malformed plans, retirement to zero resources and lease release, source full checkpoint equality after explicit resume. Retain all read-only qualification and regression checks. No change to release gates, platform scope or canonical law.

## Boundary and next gate

Only observable declared JSON state is verified. Candidate initial unaffected state is its own fresh witness, not a copy of unrelated live source state. This is a finite trial, not a retained mutating service, old/new behavioral equivalence proof, persistent transaction, live routing switch or source write. No hidden-state or arbitrary-effect proof, hard total memory bound, or hostile host guarantee. Caller may resume its original fence; if source authority is lost, the trial refuses but does not provide a recovery lock. Next gate: private exact-pin write admission with independently specified before/after scoped checkpoint, verified compensation and fail-closed unresolved recovery. No source commit or self-modifying authority in this revision. Installed mirror and local gate-integrity execution remain open.
