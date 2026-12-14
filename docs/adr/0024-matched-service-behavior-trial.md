# ADR 0024 — Matched service behavior trial

**Status:** Candidate implementation on staging; fresh CI pending. Base: 5c0a47666d2565a66d158532e6cdcd1bcd580de3 (R2, 366 canonical tests and 13 focused tests passed on staging).

## Decision

A checkpoint match is necessary, not sufficient. Add an explicit `compare(checkpoint, plan)` method to the existing one-use locked Wasm candidate handle. It first runs R2; only after checkpoint parity does it activate a disposable replica from the original verified lock under the identical closed policy. Both private replicas run the same ordered service workload with caller-supplied independent expected JSON results and complete expected final save slices. The running baseline receives no trial calls or state imports. The adapter retires both evaluation compositions, verifies lease removal and zero live ledger reservations, and retains any shutdown diagnostic across retries. A retirement failure rejects the operation; the owner is not reopened for more candidates.

The trusted caller freezes a bounded plan and checkpoint before execution (maximum 256 KiB JSON each; 1–32 service calls; maximum eight final slices). A target-provided service must be exercised, routes must match, and the final-state oracle must name every expected slice at its exact schema. The replica must restore and recapture the same checkpoint. Missing or incompatible routes refuse; an invalid baseline oracle is distinguished from a candidate mismatch. A positive `trial.status` means only the specified workload matched. The prior R2 checkpoint status remains separate. An absent trial or null trial is not behavioral evidence. Plan and checkpoint digests identify the serialized inputs; retain the source plans independently for replay.

Each arm receives equal inputs in order; first arm alternates. Record per-call host elapsed milliseconds and output digests, oracle pass flags, final-state match, and post-retirement resource ledger. Timing includes dispatch and IPC; this is descriptive measurement, not a benchmark or speedup claim. No new guest imports or host authority; no automatic promotion or live cutover. There can now be three coexisting compositions (parent, candidate, old replica), each with the existing R2 ceilings. Not a global resource quota or OS-level termination proof.

## Verification

Extend the existing real locked Wasm fixture: equivalent padded release passes; a different release retains exact checkpoint state but returns the wrong service output and must fail independent behavioral evaluation; a deliberately incorrect oracle invalidates the baseline comparison even when candidate behavior is equivalent. Observe parent checkpoint parity and services after retirement, candidate and replica zero resource counters, retained parent lease, final lease removal. Refuse empty workloads and workloads omitting the target. Retain all R2 tests. This small read-oriented fixture is not full state-changing workload coverage, representative application performance evidence, or proof of live replacement.

## Governance

Constitution canonical head observed unchanged at v7.18.0 / 0b9c52ee9026bee33aa4a01c5e61c6c2723455d6; installed mirrors remain unverified and the project pointer remains historical. Keeper proposal: compare replacement candidates and an independently activated known-good release against the same frozen external oracle and workload, and classify a failed baseline separately from a failed candidate. Never use a checkpoint match, test-only timing or candidate-generated expectation as production promotion authority. Local full execution remains unavailable; pinned typecheck and real guest execution require GitHub CI. Preserve the accepted main until these checks pass.
