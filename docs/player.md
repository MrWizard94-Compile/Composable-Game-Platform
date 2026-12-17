# CMSP Player

The graphical player is a separate Electron window. It is not the studio and it does not open the authoring workspace.

`npm run player:build` writes `dist/player`. From a checkout:

```
electron dist/player/main.cjs --export <export-folder>
```

`npm run player:check` builds that player and drives it on Linux. The check is a window observation. It is not a Windows installation and it does not certify a speaker or a gamepad.

A desktop pack includes `dist/player`. `CMSP.exe --play <export-folder>` uses the same window and does not start the studio server. That path was not packed or launched on Windows in the session that added it. `node player.mjs` remains the text player. It needs Node 22. It is not this window and it is not a Windows executable.

## Before Run

The folder must contain `export-integrity.json` with format `cgp.export-integrity/1`. The player hashes every listed file before it imports anything. A missing record, a bad hash, a symlink, or an unexpected `.mjs`, `.js`, `.cjs`, `.wasm`, or `.node` is refused. A hash is integrity, not a publisher signature.

Run is the explicit trust step. The player compares every sealed file with the bytes it already hashed. If a file changed, it refuses before import. Package JavaScript is then copied from those verified bytes into a private directory and imported from there. A module that exports `openResources` receives a copy of its package paths from that same record. That includes a nested path such as `art/sprite.png` under `packages/<moduleId>/`. The view is closed on shutdown. Package JavaScript then runs in the Electron main process with the trusted-in-process policy. That policy is filesystem, network, and operating-system access. It is not a sandbox. The renderer stays sandboxed: context isolation, no Node integration, and `sandbox: true`. Do not set `CGP_DESKTOP_NO_SANDBOX`.

`org.cgp.runtime-shell` may be named with `role: "platform"` and no file. That still uses the bundled shell. Every other module must have its own file and a sidecar manifest. The executable is not trusted as a place to embed the manifest. A locked export copies those files from the verified snapshot. Other package files keep their package-relative path under `packages/<moduleId>/`. A path that escapes the package throws. An older export that named a single file `<moduleId>.<file>` still inspects.

## What the window does

The page paints `runtime.frame`. It reads `runtime.bindings` for keyboard and mouse actions. It starts a timer only when `runtime.clock` returns `mode: "fixed"` and the composition declares `step`. Pause stops that timer and suspends the audio context. Keyboard and mouse still act, and they do not resume the audio context. Freeze input ignores those devices. Step is the manual action and still runs while input is frozen or the timer is paused. A second step that arrives while one is running is ignored in the page and refused by the session. Resume starts the timer again. Restart calls `runtime.seed` with the sealed scene and clears the simulation pause. Stop shuts the composition down and closes the window. Closing the window waits for that shutdown and logs a shutdown error instead of treating it as success. Two Run clicks share one composition. A seed failure does not mark the export imported.

Audio cues use the structured `cue` or `outcome` from the runtime status. The page does not look for the words Win or Fail. A tone is an oscillator or a PCM buffer from `runtime.tone`. The Linux check showed the text `tone 180 Hz`. That is not a measured speaker.

Poll gamepad uses `navigator.getGamepads` when a pad is connected. The Linux check had none.

Save calls the host save document. If no module declared a save, the player says so. The file is `<export-name>.player-save.json` next to the export directory, not inside the hashed folder. The host writes a temporary file and renames it. A document whose fingerprint or profile name does not match this composition is refused.

## Reproduce the Linux check

Node 22, the lockfile already installed, and a display or `xvfb-run`. On a machine without GTK, the check uses `/tmp/cgp-root/usr/lib/x86_64-linux-gnu` when that directory exists. GitHub's Linux desktop job installs GTK itself.

```
npm run player:check
```

The script writes `dist/player-evidence/`. A refused export disables Run. A sealed yard export does not import until Run, then accepts keyboard, click, pause, save, restore, restart, and stop. The yard module is not in the bundled registry and its source does not import Node.
