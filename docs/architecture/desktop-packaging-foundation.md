# Desktop build and installation

Overseer uses one direct build/install path plus real consumer proof. Packaging is a thin delivery
wrapper, not an architecture lane. Release-candidate namespaces, staging contracts, provenance
inventories, attestations, promotion machinery, and rollback frameworks are intentionally retired.

## Application payload

`mise run build` compiles the Electron main process, browser renderer, and `overseerd` into ignored
worktree-local output. The desktop client and optional foreground daemon retain these boundaries:

- no systemd unit, maintainer hook, or automatic activation;
- the canonical orb asset supplies desktop, tray, package, and Android launcher identity;
- packaged production clients use the explicit production control route and never fall back to a
  local daemon;
- closing the main window hides the client to the tray; only **Quit Overseer** ends Electron.

## Private Flatpak client

`mise run package:flatpak:build -- --version <SemVer>` builds the private Flatpak bundle below
`dist/flatpak/`. Install that bundle directly and validate the installed application itself. A
passing build is insufficient: the client must launch, reach the configured Overseer service, and
complete the relevant consumer flow without exposing the control token to renderer JavaScript.

The sandbox grants only the capabilities the client uses: network, PulseAudio, Wayland with X11
fallback, IPC, and DRI. It has no home/host filesystem grant and no session/system bus socket grant.
The application does not start or manage the separately owned daemon.

Public distribution is not part of the current project plan. If Bex explicitly requests a concrete
distribution operation later, implement only the minimum mechanism required by that destination.
Do not revive a general release pipeline around it.
