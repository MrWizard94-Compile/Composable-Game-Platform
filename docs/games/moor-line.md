# Moorline

Moorline is a third composition. It is a boat, a dock, and a rock. It does not use the simulation ledger, the court grid, or the drill pit.

East adds eastward speed, then one axis-aligned step at `dt = 1`, then halves that speed. The dock is a trigger. Overlap berths the boat. South drifts toward a solid rock. A solid hit hulls the boat. The win cue is a short PCM buffer at 8000 Hz. Other cues are oscillators. `assets/chart.json` is package data (`{"water":"moor"}`).

Save and restore use the module's own `exportState` / `importState` (`save` 1.0.0). The in-process module closure is one boat for that loaded implementation. Two live Moorline compositions in one page would share it. The studio runs one composition.

The studio launches Moorline by calling runtime slots. It does not contain a Moorline branch.
