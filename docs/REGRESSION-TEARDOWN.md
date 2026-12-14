# Canonical regression teardown repair

**Candidate base:** `4a57f02b8fcb99e299985c52a5aae007ba0135bc` (CMSP staging). The accepted main has not changed.

## Root cause

Historical Foundations run [48022967636](https://github.com/MrWizard94-Compile/Composable-Game-Platform/actions/runs/48022967636), job 147328419605, reported two `hookFailed` EACCES errors in composition-lock.test.ts while unlinking immutable shell-stage/cgp-package.json. It then ceased reporting tests until cancellation; orphan Node/esbuild processes were terminated. Runs 48020036850, 48001547747 and 47640995018 also stopped at the same alphabetical region of the suite. These failures predate CMSP impact analysis.

A local Node 22.16.0 negative control, run as unprivileged nobody, created an immutable directory and a real listening HTTP server, then registered filesystem deletion before server closure in separate Node test after hooks. The first hook raised EACCES, the second hook did not run (its close marker never printed), and the process exceeded a six-second external timeout (exit 124). This reproduces the failure and the leaked listener mechanism; it is not a reproduction of every historical CI job.

## Repair

- Both composition-lock tests and the installed-player integration use one ordered fixture teardown: await normal console shutdown (including session drain), then remove only the owned temporary tree with existing removeOwnedTree. Never thaw production packages, follow symlinks, or change package immutability. Failed server close is reported and the store is retained.
- HTTP requests have a 30-second total deadline; response errors reject. The installed-player subprocess has a 30-second timeout and its error is asserted.
- A focused CI step runs module impact and the three fixture/integration files with a two-minute test timeout and ten-minute step ceiling. The original canonical npm test command still runs every former test, plus the new fixture test. Its step has a twenty-minute ceiling. A timeout fails the gate; there is no force-exit, skipped assertion, or success-on-failure policy.

## Verification

The two new tests (four reported tests including nested cases) ran on Node 22.16.0 as nobody against the exact helper and existing owned-tree implementation: 4 pass, 0 fail, 0 cancelled, 0 skipped; process exited normally in about 0.31 seconds. One verifies the immutable file exists when the server closes and that the tree is gone afterward; the other verifies cleanup before server initialization. Local GitHub DNS is unavailable, so the full repository dependency checkout and integration suite must be checked on the new staging revision through GitHub Actions. Existing gate integrity is preserved. Current live job logs for 49232397771 were unavailable (404); its precise blocked operation remains unconfirmed.

## Governance

Source orientation remains v7.18.0 / 0b9c52ee9026bee33aa4a01c5e61c6c2723455d6. Full mirror verification and independent acceptance are open. Keeper proposal for the existing testing/lifecycle rules: register ordered cleanup before fixture setup, and prove that a failure in one teardown obligation cannot strand a listener or owned worker. The test must fail rather than be forced to exit green. This is a review proposal, not accepted law.

Retain staging until exact-revision focused and canonical checks pass. Revert this commit if the repair is disproved; do not weaken the full test suite.
