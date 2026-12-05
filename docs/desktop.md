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

`npm run desktop:check` builds the studio and the shell, opens the window, resizes it, switches between two empty project folders, and checks the shutdown order. On Linux without a display it uses `xvfb-run`. If `openbox` is on `PATH`, the check also requires minimize, maximize, and restore to report true. Without a window manager, those three flags are printed and are not treated as a pass for minimize or maximize.

The check in this checkout opened the window and resized it. Minimize and maximize stayed false because Xvfb had no window manager. That is not a pass for those two controls, and it is not a Windows installation.

## Windows package

Packaging does not sign the executable. There is no purchase and no certificate.

```sh
node --experimental-strip-types scripts/pack-desktop.ts -- --win portable
```

On a Windows machine this writes `dist/desktop-pack/CGP-portable.exe`. That file is a portable Electron build. It is not an observed installation.

An NSIS installer, when the pack command is given `--win nsis`, writes `dist/desktop-pack/CGP-setup.exe`.

Install from that setup executable with the wizard. It is per-user unless the person running it elevates, and the installer asks for a directory. Remove it from Windows Settings, Apps, or by running the uninstaller the setup program registers. Uninstall does not delete the user-data directory, so `settings.json` and the content store remain until that folder is deleted.

A portable build has no installer. Remove it by deleting the executable and the user-data folder.

The end user of a packaged build does not install Node or run npm. This checkout command still needs Node because it *builds* the package.

A generated executable that nobody launched is not installation acceptance. A passing `desktop:check` is a window observation of the development shell. The Windows portable smoke launches `CGP-portable.exe` with `CGP_DESKTOP_SMOKE=1` and expects `smoke.json` with `"ok": true`. That smoke is not a human install or uninstall.

## Not claimed

- A physical Windows install and removal observed on a user machine.
- A signed installer.
- An app that runs a scored game without the studio's existing limits.
- Untrusted JavaScript isolation.
