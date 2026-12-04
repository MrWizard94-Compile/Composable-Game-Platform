# Gate Drill

Gate Drill is a second composition. It is not a rename of Lantern Court and it is not a general engine.

The board is 5 by 5. The border is blocked. The runner starts at `(1,1)`, the pit is `(2,2)`, and the gate is `(3,3)`. One orthogonal step uses `orthogonalDestination` from `src/modules/present.ts`, the same helper Lantern Court's player step uses. Stepping on the pit loses. Stepping on the gate wins. There is no warden and no lamp.

`org.cgp.drill-core` owns the optional `present.tone` service. `org.cgp.present-tone` returns different frequencies from `org.cgp.play-tone` (a wall is 98 Hz, a win is 784 Hz). The console plays whichever slot the running scenario connected. Both games still use Simulation Core, the ledger, the witness, and the Wasm boundary. The grid painter in `present.ts` draws occupancy for both boards. It is not a renderer, an input stack, or an audio engine.

Profile: `profiles/drill.json`. Tests: `src/modules/drill.test.ts` and the stored-project half of `npm run console:studio`.
