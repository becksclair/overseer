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
recipes must preserve this tree and may add only format-owned metadata. Native-format build,
install, run, update, uninstall, signing, and publication tasks remain absent; the Flatpak adapter
below is the first format-specific lane.

The daemon binary is package input, but no systemd user unit is shipped yet. The current daemon's
release environment, credential/enrollment ownership, and production endpoint defaults belong to
later runtime and security slices; a unit cannot be enabled safely before those contracts are
frozen. Desktop runtime, tray, package-root, hicolor installation, Flatpak metadata, and Android
launcher resources now derive from the canonical transparent orb asset at
`assets/branding/overseer-orb-icon.png`. AppStream metadata uses the approved canonical public
homepage at `https://heliasar.com/projects/overseer/`.

## Private Flatpak foreground mode

`mise run package:flatpak:build -- --version <SemVer>` now consumes the staged package root and
produces a single-file private Flatpak bundle below `dist/flatpak/`. The package keeps the stable
`com.heliasar.overseer` identity, pinned Electron runtime, Freedesktop/Electron BaseApp `25.08`,
and Zypak sandbox boundary. It is a local/private artifact only: the task does not sign, publish,
install, enable a service, or create an Overseer distribution remote.

Build dependencies are retained below `${XDG_CACHE_HOME:-$HOME/.cache}/overseer-flatpak/flatpak-user`
and reused on later builds. An explicit `FLATPAK_USER_DIR` overrides that default when a separate
builder store is required. The build ensures that store has the Flathub dependency remote needed
for the pinned runtime; that remote is not an Overseer publishing or update channel.

The installed command owns one self-contained foreground `overseerd`. It creates an ephemeral
control token, selects an available loopback port, stores the ledger below Flatpak's XDG data
directory, waits for `/health`, and reaps the daemon when the Electron process closes. A lock
prevents two foreground daemons from sharing the same ledger. No systemd unit, background/wake
path, native-companion fallback, or host-service discovery is shipped.

Closing the main window does not close that Electron process: it hides to the system tray, and a
tray left-click restores the window. The explicit **Quit Overseer** tray action remains the
foreground-lifecycle boundary that closes Electron and allows the packaged launcher to reap its
owned daemon. This is desktop shell persistence, not background Android voice or a detached daemon
service.

The static sandbox permissions are network (provider, OpenCode, and loopback control), PulseAudio
(microphone and playback), Wayland with fallback X11, IPC, and DRI. There is no `home` or `host`
filesystem grant and no session/system bus socket grant. Electron's existing main-process media
permission gate remains authoritative for the local renderer. Provider and OpenCode credentials
must be explicitly present in the launch environment; the generated loopback control token stays
in the launcher, daemon, and Electron main process and is never exposed to renderer JavaScript.

The build stages the canonical orb asset into the Electron runtime and the standard hicolor icon
location; the Flatpak manifest installs that staged icon. Android keeps generated density-specific
legacy, round, and adaptive-foreground resources from the same centered, near-unpadded source.
Public distribution, Flathub, signing, update infrastructure, and optional native companion mode
remain separate work.
