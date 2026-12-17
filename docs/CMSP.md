# Composable Modularized Software Platform migration

The repository is now [Composable-Modularized-Software-Platform](https://github.com/MrWizard94-Compile/Composable-Modularized-Software-Platform). This follows ADR 0021 and replaces its temporary branding and executable freeze. Git history is unchanged. Keep the retired repository address vacant for redirects.

Use the new checkout path in automation. Existing clones can update origin with

```sh
git remote set-url origin https://github.com/MrWizard94-Compile/Composable-Modularized-Software-Platform.git
```

New builds use CMSP, CMSP Player, CMSP-portable.exe and CMSP-setup.exe. Update shortcuts and deployment scripts when switching releases. Existing binaries and historical release checksums remain as published. Keep the previous installer and back up your project and profile before upgrading. For rollback, uninstall the new build and restore the previous build and profile. Do not run the two editors on the same writable project.

The installer retains net.wpaistudio.cgp. A packaged desktop with an existing CGP profile reuses it. CMSP_DESKTOP_USER_DATA and CMSP_PLAYER_USER_DATA override their older names. Existing test switches, private IPC, module coordinates, package integrity prefixes, scene and lockfile formats, and CSS contracts remain stable. Do not rewrite existing projects or signed package contents. Historical module manifests retain original authorship.

Qualification requires Windows packaging and install checks, Linux and Windows tests, browser and desktop exercises, WIT and Aether parity. A clean installation does not prove in-place upgrades on every prior Windows configuration. This change does not authorize deleting profiles or migrating stored data.
