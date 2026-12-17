# Lantern Court

Lantern Court is CMSP's first playable reference game. It is not a Foundations feature. Foundations still do not know what a player, a wall, or a win is.

## Mission

Exercise the accepted composition, simulation, save, and console contracts with a game a person can finish. Keep the host domain-neutral. Show that one module can be replaced, one module can be removed, and an illegal pair is refused.

## Constraints

- Caller-driven steps only. The court does not start a clock. Study 014 still holds: the ledger is authority, a direct commit is outside this game's runner, and positions stay integers.
- The simulation ledger cannot add or remove entities after the seed. Collection moves a lamp to a shelf cell.
- JavaScript modules in this game run in-process. They are not a sandbox. The boundary guest `org.cgp.sim-bound` still runs in the Wasm isolate and clamps 0 through 1000.
- Windows and macOS still refuse Node `activateProject` for JavaScript before a composition lease. The console can launch a locked project by importing verified `module.mjs` bytes in the page. That path does not use the Node activation directory and does not make Windows or macOS Node activation safe.
- No physics engine, asset cook, or native exporter is claimed. Orthogonal steps are shared with Gate Drill through `src/modules/present.ts`. That helper is not a physics engine.

## Alternatives

1. Draw a scripted canvas that never calls `advanceSimulation`. Rejected. That would not be the platform.
2. Put court rules in Foundations. Rejected. The host would learn a game.
3. Reuse `org.cgp.sim-move` for the player. Rejected. That module moves every entity by a velocity and cannot express walls.
4. Delete lamps from the ledger when collected. Rejected. A commit that changes the entity set is refused.

## Selected design

The board is 7 by 7. `y` grows south. The player moves one open cell per accepted step. Three lamps move to shelf cells `(100,0)`, `(101,0)`, and `(102,0)` when the player enters them. The exit is a cell. The warden is a separate module.

Pipeline order on `sim.systems`:

| Order | Module | Effect |
|---|---|---|
| 10 | `org.cgp.play-court` | Player move and lamp shelf |
| 15 | `org.cgp.play-patrol` or `org.cgp.play-still` | Warden |
| 20 | `org.cgp.sim-bound` | Wasm clamp |
| 30 | `org.cgp.play-court` | Revert a command that landed on a blocked cell |
| 35 | `org.cgp.play-court` | If the court was already won or lost, fail the step before commit |

`org.cgp.play-core` owns `play.motion` as a policy. Patrol and still both connect to it, so loading both is `slot.conflict` and nothing from that slot is activated. `org.cgp.play-tone` is an optional service. It returns a frequency and a duration. The console plays that tone with Web Audio. Removing the module leaves the court playable and silent.

Win: every lamp is on its shelf and the player stands on the exit, and the player is not on the warden. Lose: the player and the warden share a cell. The step that reaches either result commits. The next step is refused and the ledger does not move.

Profiles: `lantern`, `lantern-still`, `lantern-silent`, and the intentional refusal `lantern-clash`.

## Risks

- A system that keeps its own score during the proposal will not roll back. The court does not. Outcome is derived from the ledger.
- Shelf cells must not be treated as walls. Bounds check shelves before the board.
- The in-process half can touch the machine. Do not treat this game as the isolation story. The Wasm guest is the isolated participant.
- Save data is the existing module save document. When the console was started with a profile path, Save writes `project.save.json` beside that profile. Restore reads it again after a reload. The lease token never goes to the page.
- The Play readout's win and lose labels use the reference rules shipped with the console. A replaced rules package can disagree with those labels. The committed step is still the packaged system.

## Tests

- `src/modules/play.test.ts` searches a winning path, replays it through `advanceSimulation`, checks the Wasm stage, refuses a further step, swaps the warden, removes tone, refuses two motions, bumps a wall, saves and restores, and times 200 steps.
- `npm run console:lantern` launches Chromium, uses every named control (Launch, North, West, East, South, Wait, Save, Restore, Restart, Stop, and the profile menu), checks oscillator frequencies rather than only the tone text, wins the court, refuses the clash profile, and does not copy a screenshot into the source tree.
- `npm run console:studio` registers real release packages, edits a project, locks it, launches those bytes, and plays both Lantern Court and Gate Drill.
- Node, Linux, macOS, and Windows manual play of the console is not yet recorded. Windows and macOS CI still do not run this game.

## Play

```sh
npm ci
npx playwright install chromium
npm run console
```

Open the printed loopback URL, choose Play, leave the profile on Lantern Court, and press Launch. North, south, east, west, Wait, or the arrow keys request one step. Save writes beside the project profile when one is configured. Restore reads that file. Stop shuts the composition down and releases a stored-session lease. Launch seeds a new court. The Project view can pin registered packages, lock them, and launch that stored set. See [Gate Drill](gate-drill.md).
