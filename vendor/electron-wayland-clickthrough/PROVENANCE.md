# Private dependency snapshot

This directory is the TypeScript consumer surface derived from private repository
`becksclair/electron-wayland-clickthrough` at tag `v0.2.0` (`e91fd11`).

It supports Linux x64 glibc on native Wayland with ABI compatibility probing
(`minimumElectronMajor: 35`, `minimumNapiVersion: 9`) and verified evidence for
Electron `42.1.0` and `45.4.1` (KWin and headless wlroots/`labwc`).

The native `.node` binary is deliberately not vendored here: `scripts/build-desktop.ts`
resolves a local build or downloads and SHA-256-verifies the pinned `v0.2.0` release
asset into `~/.local/lib/electron-wayland-clickthrough/v0.2.0/`, and release staging
places it outside ASAR at Electron's `resourcesPath` (or beside the bundled main script
for unpackaged development/QA runs).
