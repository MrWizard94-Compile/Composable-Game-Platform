# ADR 0022 — Qualified replacement, first checkpoint rehearsal

**Status:** Staging candidate; integration evidence pending. **Base:** d3e05fc87c370ab689b228df6ac1ac958731df70.

## Objective

Qualify an intentionally narrow first step toward module replacement and operational continuity. A change to one module release is rehearsed in a second, disposable composition while the original remains available. Do not add hot-swap behavior or change existing execution authority.

## Public API

`reviewReplacement(current, candidate, moduleId)` is read-only. It accepts two clean active host-produced compositions, different execution sessions, the existing trusted in-process backend and exactly one explicitly selected release change. Module IDs, other versions, declared capabilities, dependencies, permissions, save schema versions, resolved slot contracts, order and contribution identities must remain unchanged. Presentation metadata is not package identity. It returns the existing advisory impact report on success. Refusal is explicit, and no hooks are called.

`rehearseReplacement(current, candidate, moduleId, checkpoint)` accepts the caller's previously captured `CaptureReport`. The caller creates and exclusively owns a separate trusted candidate and provides a host-produced checkpoint; no untrusted external input or arbitrary code-loading route is added. Candidate restore and recapture share its existing exclusive lane. Every declared save slice must be present exactly once at the exact declared schema version. Candidate import and independent export must round-trip the snapshot exactly. An incompatible or incomplete checkpoint is refused; any failure after candidate restore begins means discard the candidate. No parent hooks are invoked by this operation, no active dispatch target is switched, and no state or lease is published.

The caller must keep the candidate private during rehearsal, including read-only dispatch. The trusted in-process backend is not a sandbox, and identical declarations cannot prove independence of globals or external effects. State outside the declared save slices is not covered. The snapshot can become stale as the parent continues to serve requests. A checkpoint match is **not** permission to cut over or promote a module, not a content identity attestation and not a proof of safe replacement. Immutable package identities, policy/resource compatibility, consumer behavior, data migration, in-flight work, final state freshness and recovery remain separate gates. This pilot deliberately refuses cross-backend transitions and schema changes.

## Verification plan

Use the public API with real host composition, service dispatch and save hooks. Hold candidate import on a test-controlled promise, observe two successful parent service calls during the hold (including a separate module), then release and compare candidate state against the old checkpoint while parent state has advanced. Retire the candidate and verify the parent remains available. Refuse unchanged release, incompatible save schema, slot contract change, unrelated release drift, same session, stale metadata, missing/duplicate slices and inactive runtime. Exercise a throwing importer and a successful import that silently drops state; neither may match. Require the existing canonical regression suite, typecheck, browser and desktop checks and sibling bridge tests at the candidate revision. The focused workflow also includes the new tests; timeouts remain failures.

## Next increment

After this narrow rehearsal is qualified, apply it to exact locked package identities and a real independently isolated backend with measured resource ceilings. Establish a separately reviewed admission and maintenance/cutover contract; do not turn a checkpoint match into automatic activation. A state migration across versions requires its own consumer evidence. Retain known-good state and distinguish old/candidate availability from an atomic, durable ownership transfer.

## Governance and limits

This is one additive increment of the [WPAI modular architecture principle](https://github.com/MrWizard94-Compile/Operation-Pinky-and-the-Brain/blob/ba38b08942f43933adcf8ae868d4b9e99e5d2bf1/docs/MODULAR-ARCHITECTURE.md). Accepted law source observed at 0b9c52ee9026bee33aa4a01c5e61c6c2723455d6 (v7.18.0); installed Windows mirrors remain unverified. Local Git access fails DNS, so real host execution and pinned typechecking are delegated to the existing repository CI rather than claimed locally. Keeper proposal for ENG-CODE-001 / MIG-VERIFY-001: qualify side-by-side replacement using a held candidate operation, successful unaffected baseline calls, complete checkpoint parity and failure/disposal evidence; a stale snapshot or graph compatibility alone never proves live cutover. This is not accepted constitutional law.
