# Private dependency snapshot

This directory is the TypeScript consumer surface derived from private repository
`electron-wayland-clickthrough` at commit `b3f34aa29b0cb2323c135792ccd2117b7405b86f`,
with its Electron compatibility target updated for Electron 45.4.1.

It remains private and supports only Linux x64 glibc, native Wayland, Electron
45.4.1, with KWin and headless wlroots (`labwc`) as verified environments. No minimum glibc,
publication readiness, other Electron release, or other compositor is claimed.
The native artifact is deliberately not vendored here: release staging requires
an explicit inspected artifact and places it outside ASAR at Electron's
`resourcesPath` (or beside the bundled main script for unpackaged development/QA runs).
