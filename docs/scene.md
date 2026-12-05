# Scene document and player

`cgp.scene/1` is owned by `src/modules/scene.ts`. Foundations do not import it. The World view and `org.cgp.scene-stage` share the document. Neither one branches on Lantern Court, Gate Drill, or Moorline.

A scene names a camera, a grid of 0, 8, or 16, entities, and assets. An entity has one transform, an optional parent, and at most one sprite and one body. Parent chains stop at depth 8. Cycles are refused. Assets are base64 `image/png`, `image/jpeg`, `audio/wav`, or `application/json`. A sprite may name an asset that is present in the document. The editor keeps up to 40 undo snapshots.

`org.cgp.scene-stage` contributes the runtime slots. `runtime.seed` accepts `{ scene }` and otherwise starts empty. `runtime.act` accepts `step` and runs one `stepWorld` call at `dt = 1` with gravity of 1 pixel per step. The clock hint is fixed at 10 Hz. The studio does not start that clock until Resume. If elapsed time would require more than four steps, the studio pauses and does not mark those steps done.

The scene file is written beside the project profile as `<profile-stem>.scene.json`. It is not stored in the content store. Play finds the bundled profile whose pins include `org.cgp.scene-stage` and passes the open document to `runtime.seed`. Saving the scene does not modify the studio source.

## Limits

This is not a production renderer, physics engine, or audio graph. Sprites are rectangles or one image. There is no animation clip, material, or 3D path beyond the frame contract's image operation. Physics does not rotate bodies and does not do continuous collision. The mixer is linear gain, three channels, and voice caps. It does not decode wav bytes into the mixer yet. A wav import is stored and listed. Gamepad mapping is a pure function; the Poll gamepad button reads `navigator.getGamepads` when the browser has one and does not claim a physical controller was tested. Missing images paint magenta and are listed.

Desktop window controls are not in this document. `apps/desktop/lifecycle.ts` only plans settings validation and shutdown order. No Electron window was opened in this workspace.
