# Private dependency snapshot

This directory is the TypeScript consumer surface derived from private repository
`electron-wayland-clickthrough` at commit `b3f34aa29b0cb2323c135792ccd2117b7405b86f`.

It remains private and supports only Linux x64 glibc, native Wayland, Electron
42.3.0, with KWin 6.7.3 as the current acceptance environment. No minimum glibc,
publication readiness, other Electron release, or other compositor is claimed.
The native artifact is deliberately not vendored here: release staging requires
an explicit inspected artifact and places it outside ASAR at Electron's
`resourcesPath`.
