# CGP desktop shell

The desktop shell is an Electron window around the existing studio. It is not a production engine, and a lifecycle unit test is not this window.

Version 0.5.0 of the repository is the first shell that opens that window. It does not mean Goal 005 is done.

## What the window does

- Opens one native window titled `CGP · Composable Game Platform`.
- Loads the studio from a loopback server owned by the same process.
- The page has no Node integration. Context isolation stays on. The window refuses new windows and navigation away from that loopback origin.
- File menu: new project folder, open project folder, recent folders, quit.
- View menu: reload, minimize, maximize, restore, reset size.
- Shortcuts: Ctrl/Cmd+N, Ctrl/Cmd+O, Ctrl/Cmd+R, Ctrl/Cmd+M, F11, Ctrl/Cmd+Q.
- A new project folder gets `project.json` with no module pins. The studio does not pick a scene provider for it.
- Settings and the recent list are `settings.json` in the Electron user-data directory.
- Close runs composition shutdown, then session release, then the loopback server, then quit. If composition shutdown throws, the lease is not released and the window stays open.

Stored packages still run only after trusted-development authorization. That is not a sandbox. Windows and macOS Node JavaScript activation is unchanged and still refuses before a lease. Browser Wasm `resource_read` is unchanged.

## Run it from a checkout

The checkout still needs Node 22 and the system libraries Electron uses.

```sh
npm ci
npm run desktop
```

`npm run desktop:check` builds the studio and the shell, opens the window, fits the content size to the display work area, switches between two empty project folders, and checks the shutdown order. When the work area can hold 1100×720, the check requires that exact content size. A smaller display must land on the fitted size; the log records the work area and frame inset. The check does not accept an arbitrary size.

On Linux without a display it uses `xvfb-run`. If `openbox` is on `PATH`, the check waits until that window manager claims the display and then requires the minimize, restore, maximize, and unmaximize events. A missing `xprop` next to `openbox` is a failure, not a skip. Without a window manager, those flags are printed and are not a pass for minimize or maximize.

Screenshots are written to `dist/desktop-evidence/studio-<platform>.png`. The Foundations workflow uploads that directory. The check deletes only its temporary user-data directory.

The check in this checkout can open the window under Xvfb. Minimize and maximize are not a pass here unless a window manager is actually running. Foundations run `47591268145` on `262fba6` passed the Linux, Windows, and macOS desktop window jobs. The portable job `145897950244` passed VERSIONINFO, started the studio server with the sandbox still on, and then failed smoke: `content size 960x607 != 1008x655 work=1024x720 frame=16x65`. The development check had resized to 1008×655 before maximize. The packaged check resized again in the same turn as unmaximize, and Windows restored the pre-maximize 960×607 after that event. `apps/desktop/window-exercise.ts` is now the sequence for both checks. It waits until the restored size is stable and then requires the exact target. That change has not been observed on Windows. Those window passes do not close packaging. The installer step did not run.

## Windows package

Packaging does not sign the executable. There is no purchase and no certificate. Resource editing writes the icon and version into the unpacked executable. That is not code signing. `build-provenance.json` labels the binaries unsigned.

`FileDescription` and `ProductName` are `CGP`. `CompanyName` is `Wizard Productions AI Studio`. The long description is `LegalCopyright`, because this builder does not copy the npm description into `FileDescription`. File and product versions are `0.5.0` or `0.5.0.0`. The executable must be x64, must contain a group icon, and one icon resource must contain the CGP icon image bytes. `scripts/pe-version.ts` reads those resource fields. It does not check a signature.

```sh
npm run desktop:pack
```

On a Windows machine this writes `dist/desktop-pack/CGP-portable.exe`, `dist/desktop-pack/CGP-setup.exe`, `SHA256SUMS`, `NOTICES.txt`, `INSTALL.txt`, and `build-provenance.json`. The pack step refuses to finish if the unpacked application is missing the shell, the studio server, the icon, or the esbuild binary for that machine. It also refuses if the VERSIONINFO or icon resource check fails. A failure writes `metadata-check.txt` and is not a qualified build.

`node --experimental-strip-types scripts/smoke-desktop.ts dist/desktop-pack/CGP-portable.exe dist/desktop-pack/diagnostics/portable` launches that portable executable. It does not set `CGP_DESKTOP_NO_SANDBOX`. The smoke record is `ok: true` only when minimize, maximize, restore, the fitted content size, and shutdown all succeed. A missing record, `ok: false`, or a non-zero exit is a failure. The script prints `startup.log` and `smoke.json` and, when a third argument is given, copies them there. A file named `CGP-portable.exe` is not evidence that this happened.

Install `CGP-setup.exe` with the wizard. It is per-user unless the person running it elevates, and the installer asks for a directory. It requests a desktop shortcut and a Start Menu shortcut named `CGP`. Remove it from Windows Settings, Apps, or by running `Uninstall CGP.exe` in the install directory. Uninstall does not delete the user-data directory, so `settings.json` and the content store remain until that folder is deleted.

Windows CI runs the portable smoke and, only after that smoke passes, `scripts/install-desktop.ts` against `CGP-setup.exe`. The silent install uses `/S /D=<path>` with `/D` last and unquoted, so the path must not contain spaces. The script smoke-launches the installed `CGP.exe` without disabling the sandbox, then runs the uninstaller with `/S` and requires `CGP.exe` to be gone and the Start Menu shortcut to have existed. That is CI evidence, not physical acceptance. Diagnostics stay under `dist/desktop-pack/diagnostics`. The qualified artifact name `CGP-windows` is uploaded only after those steps succeed. A failed pack is uploaded as `CGP-windows-unverified` and is not a release. An unsigned development prerelease is a separate job. It runs only on `main` after the test, studio, activation, desktop, and desktop-pack jobs succeed, and only after `wit-prototype.yml` has succeeded for the same commit. The tag is `cgp-dev-<commit>`. The provenance file's `source` must be that commit. No such prerelease has been observed. Run `47591268145` did not reach it.

A portable build has no installer. Remove it by deleting the executable and the user-data folder.

The end user of a packaged build does not install Node or run npm. This checkout command still needs Node because it *builds* the package. Dependency and license notices for Electron, electron-builder, and esbuild are written to `NOTICES.txt`.

A generated executable that nobody launched is not installation acceptance. A passing `desktop:check` is a window observation of the development shell. The three native window jobs on `47591268145` are that observation. They are not the portable smoke and not an install. The portable smoke on that run failed the content-size assertion and the installer was skipped. Physical install and removal on a Human Director machine is a separate acceptance. Structured metadata passed on that run because smoke started. It is not a signature.

## Not claimed

- A physical Windows install and removal observed on a user machine.
- A signed installer.
- An app that runs a scored game without the studio's existing limits.
- Untrusted JavaScript isolation.
