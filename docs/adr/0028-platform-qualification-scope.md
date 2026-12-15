# ADR 0028 — Required platform qualification scope

**Decision:** Human Director authorized project scope change. **Implementation:** candidate on staging; fresh exact-head qualification and integration open. Frozen Constitution source `0b9c52ee9026bee33aa4a01c5e61c6c2723455d6` (v7.18.0). No canonical law amendment.

## Contract

The Director originally included macOS for inclusivity, then asked whether it could be skipped. After the proposal to retain best-effort, unqualified macOS compatibility and require Windows/Linux testing, the Director instructed "Make it so." Apply this decision to CMSP. The broader principle can inform other WPAI projects after their own platform contracts are reviewed; this commit changes CMSP only.

- Windows and Linux remain mandatory CI targets for existing workflows; not a claim of complete production support, native player coverage or physical acceptance.
- macOS native runner qualification is deferred. Preserve portable code, earlier fixes, safety refusals, tests and historical evidence. Do not assert current macOS compatibility, installer or support guarantee.
- Remove the three macOS matrix allocations from Foundations. Keep all Linux and Windows matrix entries, every job ID/dependency and all test commands. Update release notes to describe actual qualification scope. Aether and WIT unchanged. No fail-open result, skipped assertion, or new exemption for an applicable check.
- Explicitly disclose gate changes in `GATE-CHANGES.json` under TEST-REGRESSION-001. Historical failures remain failures. A new exact-head result must qualify the new scope before integration. No retrospective relabeling of an unsuccessful run.
- Preserve fail-closed Node JS activation on unsupported cleanup backends. The publication fix from e5873fd remains; native macOS confirmation is open/deferred, not inferred from Linux or Windows success.

## Baseline evidence

Exact prior head e5873fdd52f9f96ad22e0010ce46e0c5f1ec3970 Foundations run 49462367984: Linux canonical 390/390 and focused 32/32; all Windows/Linux jobs successful, macOS 26 activation/desktop successful, macOS 15 studio cancelled before steps. Aether 49462368017 and WIT 49462368051 succeeded. New exact-head Windows/Linux evidence required. No independent current macOS studio evidence; platform deferred, not passed.

Prior macOS studio failure run 49412782678 job 152106454716 showed rename EACCES; the next revision retained its root-only permission fix and negative controls. Native confirmation of that fix remains deferred. See [regression teardown](../REGRESSION-TEARDOWN.md). This scope change is not a repair of GitHub allocation capacity or a declaration that the macOS defect was closed.

## Acceptance and reversal

Require all six applicable Foundations jobs on staging (Linux canonical, Windows studio, Windows activation, Linux/Windows desktop, Windows pack), Aether and WIT on the exact candidate. Main-only release must still require all upstream jobs, validated artifact checksums/provenance/smoke/install and successful WIT on the same SHA. Main requires its own checks after authorized integration. If repository settings enforce former macOS check names, report the conflict instead of spoofing success. Rollback: restore the three matrix entries and reconcile docs/gate record under Director approval, then run fresh native qualification. No purchases or new branches.

Governance: remote source identified; installed mirror and local full gate-integrity execution remain open unless separately verified. The historical pinned source in AGENTS remains unchanged; no new canonical law is asserted.
