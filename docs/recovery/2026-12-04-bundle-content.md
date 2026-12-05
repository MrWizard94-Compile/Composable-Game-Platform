# Recovery bundle content inspection

Date: 2026-12-04. Bundle: `docs/recovery/cgp-unmerged-2026-12-04.bundle`.

The bundle is thin. `git fetch` of `refs/heads/*` finds no heads. `git bundle list-heads` lists six `refs/recovery/*` tips. Those tips were fetched into a disposable bare clone at `/tmp/cgp-recovery-scan` that already had this repository's objects. That clone was not pushed.

| Ref | Tip |
| --- | --- |
| `refs/recovery/project-lock-resolution` | `05e499ba5f438b2d2b9f5d3a2a50e08f895bd18f` |
| `refs/recovery/cross-language-adr` | `025c71c03219ee4a6eacde14461e31b5ec053f8d` |
| `refs/recovery/package-activation-lifecycle` | `bb332db438ccf510677a9c4f4e4289542b1c2614` |
| `refs/recovery/wasm-activation-snapshot` | `6f82453bb70550befc3ca2e251047ffec653c26f` |
| `refs/recovery/worktree-land` | `43cb3394e0696f9eb260036aa2a06a0a9f21cd99` |
| `refs/recovery/stash-overlay` | `f129c02e7ef18c17880b94cacd17ebbb76f425d8` |

Inspection walked 233 commits and 768 blobs reachable from those refs. Pattern scan found no private-key blocks, no AWS access-key ids, no GitHub PATs, no Slack tokens, no `sk-` or `npm_` tokens, and no quoted password assignments. Filename hits were `assets/brand/tokens.css` (design tokens) and a CSS custom-property match in `apps/console/console.css`. No secret material is recorded here because none was identified. History was not rewritten. No hosting purge was performed. The Human Director does not have a confidentiality deletion to approve from this scan.
