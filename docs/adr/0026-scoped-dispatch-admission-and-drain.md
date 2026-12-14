# ADR 0026 — Scoped dispatch admission and drain

**Status:** candidate, CI pending. Base 0050d568c9121723fc83c6ef61d40c9d1bb17f27: all three staging workflows passed, including 372 canonical and 19 focused tests. The cancelled macOS desktop job succeeded on retry. Main fast-forwarded to the tested base; subsequent main checks run independently of this staging change.

## Decision

Introduce a trusted host-owned `beginScopedMaintenance(result, changedIds)` handle. The declared impact review closure determines affected modules; fence whole slots owned or contributed to by those modules, including declared optional connections. Subscriber and pipeline routes refuse as a unit, not silently omit a handler. Before queueing or invoking any public service, pipeline, publish or save operation, register its admission. A private per-composition ledger tracks the entire admitted operation until its promise settles, including queued mutating calls. Install the fence synchronously; new affected dispatch and all new capture/restore refuse. Previously admitted calls continue under their original admission, including queued work. Drain waits only for affected admitted dispatch and whole-composition saves. Timeout is a pending result, never evidence of quiescence; the fence remains held. An explicit resume may abort maintenance or reopen after drain. A stale handle cannot release a subsequent fence. Independent public routes stay admitted; an unrelated mutating service may still wait on the existing shared lane.

## Scope and limits

This is the first R5 **public dispatch admission** boundary, not proof of module suspension. It does not stop runtime steps, direct session calls, raw payload references, private hooks, independently started work or arbitrary trusted side effects. It does not establish ownership of all execution sources, enforce graph immutability, synchronize shutdown, transfer state while fenced or authorize service cutover. Nested new operations still face the fence; an admitted operation can observe a refusal from a new nested call. The trusted owner must keep the graph stable and avoid unsupported paths; no claims of zero downtime or uninterrupted every operation. Reentrant maintenance from a hook/lane is refused; timeout bounds waiting, not running code. No automatic resume or promotion. Further R5 work requires explicit runtime/session/lifecycle qualification before any replacement can rely on this barrier for state transfer.

## Tests

Use actual host composition with a held async mutating service and a second queued service, shared pipeline and subscriber peers, and an independent nonmutating service. Verify admission before fence, pending counts, timeout, rejection without partial fanout, independent service while blocked, capture/restore denial, drain, explicit reopening and stale-handle denial. Separately hold an admitted capture while maintenance begins; new saves refuse; resume invalidates old drain. Refuse unknown targets, invalid deadlines and inactive compositions. Canonical and focused suites both include the new tests. Exact-head CI required; no local full-suite result claimed.

## Governance

Director's workflow: develop on staging while main runs post-integration checks; only integrate after both required revisions qualify. Canonical Constitution previously verified at v7.18.0 / 0b9c52ee9026bee33aa4a01c5e61c6c2723455d6; installed mirrors remain unverified. Keeper proposal: count admitted work from queue entry through settlement, fence whole shared execution routes, never treat a timeout or declaration-only graph as proof of complete quiescence. No change to canonical law.
