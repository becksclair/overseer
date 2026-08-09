# Desktop packaging foundation

The packaging foundation defines one unsigned Linux package-root payload shared by Flatpak, Arch,
and Debian wrappers. Local staging does not install, enable, sign, publish, or run anything.

## Staged contract

Run `mise run release:build -- --version <SemVer>` after bootstrapping the locked workspace. The
task compiles the Electron main process, browser renderer, and `overseerd`; copies the pinned
Electron runtime; and stages the result below `dist/release/`. The resulting tree is the shared
input for later Arch, Debian, and RPM recipes:

```text
usr/bin/overseer
usr/bin/overseerd -> ../lib/overseer/overseerd
usr/lib/overseer/
  app/
  electron/
  overseerd
  release.json
usr/share/applications/com.heliasar.overseer.desktop
usr/share/metainfo/com.heliasar.overseer.metainfo.xml
```

`usr/lib/overseer/release.json` records schema version 2, application ID
`com.heliasar.overseer`, the explicit release version, and the `linux-package-root` layout. A native
release build additionally records the strict tag, full source commit, package release, and a
SHA-256 digest over payload paths, file bytes, modes, and symlink targets. Both native wrappers
preserve that same tree and add only format-owned metadata. See [Native Linux packages](../native-linux-packages.md)
for build, validation, signing, publication, update, and rollback ownership.

The daemon binary and `/usr/bin/overseerd` command are package input, but no systemd unit,
maintainer hook, or other activation mechanism is shipped. It remains inactive until the user
explicitly runs it. Desktop runtime, tray, package-root, hicolor installation, Flatpak metadata, and Android
launcher resources now derive from the canonical transparent orb asset at
`assets/branding/overseer-orb-icon.png`. AppStream metadata uses the approved canonical public
homepage at `https://heliasar.com/projects/overseer/`.

## Private Flatpak production client

`mise run package:flatpak:build -- --version <SemVer>` now consumes the staged package root and
produces a single-file private Flatpak bundle below `dist/flatpak/`. The package keeps the stable
`com.heliasar.overseer` identity, pinned Electron runtime, Freedesktop/Electron BaseApp `25.08`,
and Zypak sandbox boundary. It is a local/private artifact only: the task does not sign, publish,
install, enable a service, or create an Overseer distribution remote.

Build dependencies are retained below `${XDG_CACHE_HOME:-$HOME/.cache}/overseer-flatpak/flatpak-user`
and reused on later builds. An explicit `FLATPAK_USER_DIR` overrides that default when a separate
builder store is required. The build ensures that store has the Flathub dependency remote needed
for the pinned runtime; that remote is not an Overseer publishing or update channel.

The installed command is a client of the separately owned Saga `overseerd`. Packaged Electron
selects the fixed `wss://overseer.heliasar.com/v1/control` route from the launcher's explicit
`OVERSEER_RUNTIME_ENVIRONMENT=production` marker and rejects
`OVERSEER_CONTROL_URL` overrides. The launcher requires `OVERSEER_CONTROL_TOKEN` and passes it only
to Electron main; it does not start, discover, or fall back to a local daemon. The Saga service,
account, protected environment, ingress, activation, and rollback remain owned by Saga Ops.

Closing the main window does not close that Electron process: it hides to the system tray, and a
tray left-click restores the window. The explicit **Quit Overseer** tray action closes the client;
it has no authority over the independently running Saga daemon. This is desktop shell persistence,
not background Android voice or service lifecycle ownership.

The static sandbox permissions are network (Saga control and providers), PulseAudio
(microphone and playback), Wayland with fallback X11, IPC, and DRI. There is no `home` or `host`
filesystem grant and no session/system bus socket grant. Electron's existing main-process media
permission gate remains authoritative for the local renderer. The Saga control token must be
explicitly present in the launch environment; it stays in the launcher and Electron main process
and is never exposed to renderer JavaScript.

The build stages the canonical orb asset into the Electron runtime and the standard hicolor icon
location; the Flatpak manifest installs that staged icon. Android keeps generated density-specific
legacy, round, and adaptive-foreground resources from the same centered, near-unpadded source.
Public distribution and Flathub remain separate work. Native distribution is limited to the
private pacman lane and the signed standalone Debian download described above.
