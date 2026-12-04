# Cross-platform validation

This is the plan and the current evidence. It is not a claim that a person has played the console on three operating systems.

| Check | Ubuntu CI | Windows CI | macOS CI | This workspace |
|---|---|---|---|---|
| Foundations, package, simulation, Lantern, and Gate Drill unit tests | foundations job | not run | not run | run before publication when the task says so |
| `npm run console:check`, `console:lantern`, `console:studio` | foundations job | not run | not run | Chromium on Linux |
| Node JavaScript `activateProject` | allowed only when directory cleanup can be pinned | must refuse before a lease | must refuse before a lease | Linux allows the existing activation tests |
| Browser stored launch | exercises verified `module.mjs` bytes inside the console page | not run | not run | `console:studio` |

The browser path does not create the Node activation directory and does not weaken the Windows or macOS refusal. A human pass on those systems is still open. Performance numbers printed by the tests (`LANTERN_STEPS_MS`, `DRILL_WIN_MS`, `STUDIO_LAUNCH_MS`) are measurements of that run, not a budget for a shipped engine.
