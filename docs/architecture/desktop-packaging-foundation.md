# Desktop packaging foundation

The first packaging slice defines one unsigned Linux package-root payload. It does not install,
enable, sign, publish, or run anything, and it does not define Flatpak runtime or daemon-mode
behavior.

## Staged contract

Run `mise run release:build -- --version <SemVer>` after bootstrapping the locked workspace. The
task compiles the Electron main process, browser renderer, and `overseerd`; copies the pinned
Electron runtime; and stages the result below `dist/release/`. The resulting tree is the shared
input for later Arch, Debian, and RPM recipes:

```text
usr/bin/overseer
usr/lib/overseer/
  app/
  electron/
  overseerd
  release.json
usr/share/applications/com.heliasar.overseer.desktop
usr/share/metainfo/com.heliasar.overseer.metainfo.xml
```

`usr/lib/overseer/release.json` records schema version 1, application ID
`com.heliasar.overseer`, the explicit release version, and the `linux-package-root` layout. Package
recipes must preserve this tree and may add only format-owned metadata. Format-specific build,
install, run, update, uninstall, signing, and publication tasks remain absent.

The daemon binary is package input, but no systemd user unit is shipped yet. The current daemon's
release environment, credential/enrollment ownership, and production endpoint defaults belong to
later runtime and security slices; a unit cannot be enabled safely before those contracts are
frozen. The desktop and AppStream metadata already use the frozen application ID, while icon files
remain owned by the parallel identity lane. AppStream metadata uses the approved canonical public
homepage at `https://heliasar.com/projects/overseer/`.

Flatpak remains a first-class planned distribution, but its manifest, runtime, permissions,
foreground-daemon mode, optional native companion, and private-remote pipeline are not part of
this foundation. Those require frozen daemon-mode and release-owner contracts first.
