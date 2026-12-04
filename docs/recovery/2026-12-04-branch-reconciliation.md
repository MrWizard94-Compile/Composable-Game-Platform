# Branch reconciliation, 2026-12-04

Baseline before retirement: `35e061114be9b45c0615c0597e56f90aeea8d925` on `main`.

Open pull requests at inventory: none. Repository rulesets: none.

The recovery bundle is [cgp-unmerged-2026-12-04.bundle](cgp-unmerged-2026-12-04.bundle). It requires commits that are ancestors of that `main` and adds six tips that were not reachable from it. Verify with `git bundle verify docs/recovery/cgp-unmerged-2026-12-04.bundle` on a clone that contains `main`. Fetch example:

```sh
git fetch docs/recovery/cgp-unmerged-2026-12-04.bundle refs/recovery/project-lock-resolution:refs/recovery/project-lock-resolution
```

| Recovery ref | Tip | Disposition |
|---|---|---|
| `refs/recovery/project-lock-resolution` | `05e499ba5f438b2d2b9f5d3a2a50e08f895bd18f` | Not merged. Four commits added an earlier lock CLI. `main` already has `src/packages/project-lock.ts` and `scripts/create-project-lock.ts` from later history. |
| `refs/recovery/cross-language-adr` | `025c71c03219ee4a6eacde14461e31b5ec053f8d` | Not merged. Closed pull request 12. `main` already has ADR 0020 and does not export a language ranking from Foundations. |
| `refs/recovery/package-activation-lifecycle` | `bb332db438ccf510677a9c4f4e4289542b1c2614` | Merge commit not reachable from `main`. The study text it introduced is already on `main`. |
| `refs/recovery/wasm-activation-snapshot` | `6f82453bb70550befc3ca2e251047ffec653c26f` | Merge commit not reachable from `main`. The snapshot work it introduced is already on `main`. |
| `refs/recovery/worktree-land` | `43cb3394e0696f9eb260036aa2a06a0a9f21cd99` | Detached local integration at `/tmp/cgp-land`. Eight commits not in `main`, all merges of branches whose file results `main` later superseded. Untracked `node_modules` only. Not merged. |
| `refs/recovery/stash-overlay` | `f129c02e7ef18c17880b94cacd17ebbb76f425d8` | Stash `overlay` made on the cross-language branch. It replaces `package.json` with an unrelated app-builder manifest. Not applied. |

These tips were ancestors of `main` (zero commits ahead) and are not in the bundle because the commits remain reachable from `main`:

| Branch | Tip |
|---|---|
| `feature/cgp-console-ui` | `0257661725a5ca19f7a81a2844e9d0ce8a38fb1c` |
| `feature/cgp-store-project-console` | `0c6b94a9c4c0d9abe9d423f306854640db5afee1` |
| `feature/cgp-visual-identity` | `b4d59c954747f60dd48ebbc33351b6655c1954da` |
| `feature/local-content-store` | `b667fea12540e901427d2f45649287f84c5f428e` |
| `feature/release-packer-staging` | `7bcb2c90f2a2a582eeba53aaf41d1ff4ac24a7b2` |
| `feature/store-reader-coordination` | `1a8097d7afd7573ceec73e2acadbfe9b3a6da0e4` |
| `feature/store-retention-gc-preview` | `49528408042833e32e1f277fa0d74c73f7b46a73` |
| `feature/verified-wasm-package-snapshot` | `f9a4bf827c3714983304d5a555e757a066217081` |
| `feature/wasm-project-activation` | `b4b0409cfced4b178b1490d87e634d3f05b40e71` |

Deletion of those remote branch names does not delete the commits. Deletion is not acceptance of the unmerged tips. The tips above were rechecked immediately before the remote delete recorded in the publication notes for this change.
