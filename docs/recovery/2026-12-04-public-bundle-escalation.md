# Public recovery bundle — escalation, not a rewrite

`docs/recovery/cgp-unmerged-2026-12-04.bundle` is a committed git bundle on public `main`. It preserves six unmerged tips that were not ancestors of `main` in a way that made deletion safe without a copy: project-lock resolution, the cross-language ADR tip, package-activation lifecycle, the wasm activation snapshot, the worktree land tip, and a stash overlay that was not applied.

A scan of the bundle for `BEGIN`, `PRIVATE KEY`, `AKIA`, `ghp_`, `github_pat_`, `password`, `secret`, `npm_`, and `sk-` found no credential material. The bundle is still a public blob. Deleting it in a new commit does not unpublish the bytes from accepted history.

History rewrite, force-push, and a GitHub secret purge were not authorized. This note records that decision. The bundle stays until the Human Director explicitly authorizes a history rewrite and a hosting purge.

Branch control that does not rewrite history was applied on 2026-12-04:

- `delete_branch_on_merge` is true.
- Ruleset `28766602`, "CGP two-branch budget", is active, with no bypass actors. It blocks creation of any ref except `refs/heads/main` and `refs/heads/staging`.
- A probe push of `refs/heads/cgp-branch-probe` was rejected with `GH013` / "Cannot create ref due to creations being restricted". The branch list after the probe was `main` only.

`tools/check-branch-names.py` from constitution `e96632030651f81a8bd5afa23de92c9064e940c3` passes on that name list. It does not check the ruleset or `delete_branch_on_merge`. Those settings are hosting state, not a file in this commit.
