# Cross-platform validation

Current scope: Windows and Linux are required CI qualification targets under [ADR 0028](../adr/0028-platform-qualification-scope.md). macOS is best-effort and unqualified, not a passed or supported target. The table describes required execution, not fresh passing results or physical acceptance.

| Check | Ubuntu CI | Windows CI | macOS |
|---|---|---|---|
| Foundations, package, simulation and game unit tests | Canonical `npm test` and focused regression | Dedicated package and activation suites | No mandatory runner |
| Console browser, Lantern, stored studio and world editor | foundations test | studio browser | No mandatory runner |
| Node JavaScript activation | Allowed only when cleanup can be pinned | Must refuse before a lease | Existing fail-closed code retained; unqualified |
| Wasm activation and resources | Canonical suite | activation suite | Unqualified |
| Desktop window | desktop window | desktop window | Unqualified |
| Player window | desktop window | Not currently required as a separate native player check | Unqualified |
| Windows portable and NSIS install/uninstall | Not applicable | desktop-pack | Not applicable |
| Aether bridge and WIT | Independent exact-head workflows | Not applicable | Not applicable |

All existing test commands, release dependencies, exact-SHA artifact checks and WIT checks remain intact. No supported-platform test is marked optional. Browser stored launch does not create the Node activation directory or weaken the Windows/macOS refusal. Windows and Linux physical acceptance and any unimplemented product acceptance remain open. No signed or physical installation guarantee follows from hosted CI.

Historical evidence, including unsuccessful macOS publication and runner allocation, is retained in [regression teardown](../REGRESSION-TEARDOWN.md), [acceptance](../acceptance.md) and GitHub Actions. Performance numbers printed by tests describe those runs, not a shipped engine budget. Reinstatement of mandatory macOS qualification requires an explicit scope decision and fresh native evidence; do not reuse a historical green check as current evidence.
