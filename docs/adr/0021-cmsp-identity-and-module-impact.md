# ADR 0021 — CMSP identity and declared module impact

**Status:** Candidate implementation; acceptance pending the integration gate.

## Decision

The Human Director designates **Composable Modularized Software Platform (CMSP)** as the product's new name. This reflects its domain-neutral role in the WPAI ecosystem, including OPB, rather than restricting its identity to game systems. Existing games remain supported reference compositions.

This increment changes source documentation and the package description, not the repository slug, npm package name, package/ABI identifiers, persisted schemas, module coordinates, executable names, branded assets or release identities. Existing `cgp.*` contracts remain authoritative. A subsequent migration must inventory external consumers and installed artifacts, test historical readers and compatibility, preserve redirects and provide rollback before changing these identifiers. This is not a claim that every visible product surface has been rebranded.

The first engineering increment supporting the modular architecture principle is a public, read-only Foundations API:

```ts
const impact = analyzeModuleImpact(composition, ["org.example.provider"]);
```

It accepts a clean, active composition result returned by the host and a nonempty selection of its known module IDs. It returns the existing composition fingerprint, normalized changed IDs, transitive declared downstream consumers, a conservative review closure, modules outside that closure and sorted edge reasons.

Forward edges are the already resolved capability and slot dependencies. For review only, a contribution's declared connection to a module-owned slot also creates a reverse edge: changing the contributor can affect its owner's behavior and other consumers. The host-owned top-level registry does not create a fabricated dependency among every registered module. The analysis never executes hooks, changes state, chooses a version, applies a replacement, or grants authority.

A module outside the closure has no path in the declared graph; it is not proven independent. Shared external resources, undeclared dependencies, state migration, new providers and changed contracts need separate review. The fingerprint is the existing descriptive composition identity, not a cryptographic package digest. Recompute from a newly qualified composition after changes.

## Verification and migration

- Local Node 22.16.0 execution of the pure algorithm on declared graph fixtures passed (downstream, reverse slot traversal, deduplication, order invariance, unknown IDs, inactive and inconsistent graphs, non-mutation).
- Strict TypeScript 5.8.3 check of the pure source against a minimal matching result-type fixture passed. This is not the repository's pinned full typecheck.
- The canonical regression suite includes a new test using the public API and real host composition: multi-hop dependencies, peer contributions, independent root registration, stable order, refusal and unchanged metadata. Full repository CI is required before promotion.
- Git access from the local execution container was unavailable (DNS); publication uses the authorized GitHub connector. No local full build, desktop or packaged-runtime acceptance is claimed.
- The previous accepted main had cancelled Foundations checks; do not reinterpret earlier partial evidence as a green release.
- This is additive and can be reverted without changing existing state, module identity or package format. No hot-swap or live continuity claim is made.

## Next bounded increment

Use the impact report in a real read-only composition inspection surface. Qualify a specific candidate replacement in an independent composition under existing trust policies and verify old/candidate compatibility, failure isolation and state continuity before introducing replacement execution. Do not equate graph analysis with safe live substitution.

## Governance handoff

Canonical law observed at Agents-Constitution 0b9c52ee9026bee33aa4a01c5e61c6c2723455d6 (v7.18.0); the project pointer carries an older source pin. Byte-exact mirror verification, full Section 0 closeout and independent acceptance remain open. Proposed clarification for Keeper under ENG-CODE-001: a declared impact closure is advisory; a component excluded by graph analysis is not proven independent of shared resources, undeclared coupling or new providers. A real consumer replacement/failure test is the independent oracle. This is a proposal, not parallel law.
