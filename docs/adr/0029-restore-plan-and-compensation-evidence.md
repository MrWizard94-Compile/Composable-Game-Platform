# ADR 0029 — Restore plan and compensation evidence (R7 foundation)

Status: implemented candidate, qualification pending. Baseline integrated main `f5c297e1efa44ea3811a56ffe473b7efc57ee0cc`. Constitution source 0b9c52ee9026bee33aa4a01c5e61c6c2723455d6.

## Defect and decision

The legacy save planner accumulates errors while building a list of valid slices, then exports and imports that list even when the overall result is unsuccessful. An incompatible or duplicated slice can therefore accompany an unintended write. Also, an import that returns normally during compensation was reported as rolled back without checking the exported state.

Refuse a plan with any validation error before invoking any state hook. Preserve warning-only behavior for missing or orphan slices. Roll back attempted imports in reverse order and verify the observable declared slices against the canonical pre-import snapshots after all compensating writes. Do not report a silent no-op, invalid export, or failed compensation as restored.

## Evidence requirements

Two independent regression cases: mixed valid/invalid plans (four error classes) invoke no export or import hooks and leave both state values untouched; positive valid plan still applies. A writing importer that throws and then silently ignores compensation must report save.rollback, not save.rolled-back. Existing successful restore, thrown compensation, async/reentrant and isolated replacement tests remain unchanged. Add the existing save suite to the focused CI step without removing any tests.

## Boundary

This is prerequisite work for state-changing replacement, not R7 completion. No source write authority through a maintenance handle, no candidate commit, no permanent routing, no protection against hidden effects, and no proof of successful import equality or arbitrary trusted hook purity. Ordinary restore still reports failure rather than holding a recovery fence; future scoped commit must preserve authority and fail closed on unverified recovery. Verification observes exported declared slices, and assumes cooperating hooks; an exporter can lie or mutate state. Installed Constitution mirror verification and local gate-integrity execution remain outstanding. No canonical amendment.
