# Scene document and player

`cgp.scene/1` is owned by `src/modules/scene.ts`. Foundations do not import it. Scene providers and the World view share the document. They do not branch on Lantern Court, Gate Drill, or Moorline.

A scene names a camera, a grid of 0, 8, or 16, entities, and assets. An entity has one transform, an optional parent, at most one sprite, at most one body, and field components named by the selected provider. Parent chains stop at depth 8. Cycles are refused. Assets are base64 `image/png`, `image/jpeg`, `audio/wav`, or `application/json`. A sprite may name an asset that is present in the document. The editor keeps up to 40 undo snapshots.

`org.cgp.scene-stage` provides capability `cgp.scene` 1.0.0. `runtime.seed` accepts `{ scene }` and otherwise starts empty. `runtime.act` accepts `step` and runs one `stepWorld` call at `dt = 1` with gravity of 1 pixel per step. It also accepts north, south, east, and west when a field named `player` is present. A field named `objective` reports Win or Fail when its sprite overlaps `target`. `org.cgp.scene-relay` provides the same capability and does not move bodies. The World view lists those providers by capability. It does not search for a module id. A connected project with one locked provider selects that provider. Two matches stay unselected until the operator chooses. The scene-stage clock hint is fixed at 10 Hz. The studio does not start that clock until Resume. If elapsed time would require more than four steps, the studio pauses and does not mark those steps done.

The scene file is written beside the project profile as `<profile-stem>.scene.json`. It is not stored in the content store. Play passes the open document to `runtime.seed`. Export writes `<profile-stem>.export/player.mjs`. Node can run that file without opening the authoring workspace. The graphical window is [player.md](player.md). Neither is a Windows installer. Saving the scene does not modify the studio source.

## Limits

This is not a production renderer, physics engine, or audio graph. Sprites are rectangles or one image. There is no animation clip, material, or 3D path beyond the frame contract's image operation. Physics does not rotate bodies and does not do continuous collision. The mixer is linear gain, three channels, and voice caps. Scene stage decodes a 16-bit or 8-bit PCM wav into that mixer when a cue plays. Other wav encodings are refused and the oscillator cue is used. Gamepad mapping is a pure function; the Poll gamepad button reads `navigator.getGamepads` when the browser has one and does not claim a physical controller was tested. Missing images paint magenta and are listed.

Desktop shutdown runs composition cleanup before releasing a package lease. The studio window has been opened on Linux, Windows, and macOS in CI. The graphical game player has been opened on Linux only. No Windows game executable was launched from this checkout.
