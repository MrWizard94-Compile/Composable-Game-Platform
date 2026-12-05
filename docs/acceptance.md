# Product acceptance matrix

Engineering tracker for Goals 001–005. A row is not done because a neighboring check passed. Goal 005 is not complete.

| ID | Intended behavior | Location | Depends on | Evidence | Status | Remaining |
|---|---|---|---|---|---|---|
| G001-host | Foundations compose exact modules without knowing a game | `src/foundations/` | none | `npm test` on `b8b3f81` and earlier; not re-cited as this checkpoint | pass on `b8b3f81` | Keep the public entry free of game ids |
| G003-slots | Studio calls runtime slots, not game ids | `apps/console/main.ts`, `org.cgp.runtime-shell` | G001-host | studio script through Moorline on `188b519` CI | pass on `188b519` | Do not reintroduce a game switch |
| G003-node-js | Windows and macOS Node JavaScript activation succeeds | `src/packages/project-activation.ts` | lease | activation jobs assert refusal before a lease | open | Do not weaken the refusal |
| G003-resource | Browser Wasm guest `resource_read` | wasm isolate | trust | not implemented | open | Browser guests still cannot read package bytes that way |
| G003-startup | Looping Wasm start stops at hook time, not the startup wait | `wasm-isolate.ts` | none | foundations CI `47470370300` | pass on `188b519` | Not a new Node isolate re-run |
| G004-scene | Author, undo, save, and play `cgp.scene/1` | `src/modules/scene.ts`, World view | runtime shell | local `console:world` on `b8b3f81`; CI world step did not finish on Linux because studio failed first | partial | CI of this checkpoint must rerun world |
| G004-state | Two compositions do not share Moorline or scene state | `ctx.keep` | Foundations keep | `authoring.test.ts` | pass on `b8b3f81` | — |
| G004-studio-ci | Stored studio passes on Linux and macOS | `scripts/check-studio.ts` | refusal cleanup | run `47536298464` jobs `145724399007` and `145724399083` failed at line 239 | fail on `b8b3f81` | This checkpoint |
| G004-windows-job | A Windows studio job success means the studio script passed | workflow | shell exit | job `145724399030` logged the same timeout, then `console:world` exited 0 and the step was green | fail on `b8b3f81` | Separate steps; Windows green did not close Linux or macOS |
| G005-refusal | A refused stored launch releases the lease and session. Stop is disabled. A later valid project can launch. A held session keeps Stop enabled | `failLaunch`, `stopAvailable`, `check-studio.ts` | G004-studio-ci | local `npm run console:studio` exit 0 after the assertion change. `stopAvailable` unit checks cover the held-session retry. No browser-injected release throw. | local pass, CI open | Linux and macOS jobs on the next push. Windows must fail the studio step itself |
| G005-types | Typecheck matches the lockfile | `package-lock.json` | `npm ci` | After `npm ci`, `@types/node` is 22.16.5 and TypeScript is 5.7.3. `npx tsc -p tsconfig.foundations.json --noEmit` exited 0. The earlier BufferSource error was a drifted install (types 22.20.5, TypeScript 5.9.3), not the lockfile. CI typecheck on `b8b3f81` had already passed. | pass locally | — |
| G005-actions | Actions run on Node 24, not the Node 20 deprecation | workflows | none | warning on run `47536298464` | open until the next run | `punycode` inside an action is upstream |
| G005-desktop | Native window, install, and shutdown that holds leases until runtime cleanup | `apps/desktop/` | product shell | `lifecycle.ts` only | open | Not a desktop application |
| G005-export | Standalone playable export | none | lock, scene, assets | none | open | A downloaded profile is not an export |
| G005-author | Capability discovery instead of a hardcoded `org.cgp.scene-stage` profile | World play | contracts | play still searches that module id | open | Do not pretend the bundled profile is discovery |
| G005-game | A game created only through the editor and exported | editor | G005-author, G005-export, G005-desktop | none | open | Bundled games are not this acceptance |
