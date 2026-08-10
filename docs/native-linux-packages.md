# Native Linux installation

Overseer's default delivery path is deliberately small: build the application directly, install
the resulting client where it will actually be used, and prove the real consumer path. The project
does not require release candidates, staging generations, provenance inventories, completion
attestations, promotion workflows, reproducible-wrapper rituals, or rollback machinery.

The desktop package contains the Electron client and the optional `/usr/bin/overseerd` foreground
command. It contains no systemd unit, maintainer lifecycle script, tmpfiles entry, or automatic-start
mechanism. Installing or updating the client never starts, restarts, or enables the daemon.

## Direct build, install, and proof

Use the repository's normal locked workspace and build the smallest artifact needed by the target:

```sh
mise run bootstrap
mise run check
mise run build
```

For the private Flatpak client, build the bundle directly, install that bundle, launch it against
the intended control service, and exercise the real user flow:

```sh
mise run package:flatpak:build -- --version <SemVer>
flatpak install --user --reinstall ./dist/flatpak/*.flatpak
```

Acceptance is consumer evidence, not packaging metadata: the installed application must launch,
connect through its configured route without a local fallback, and complete the relevant voice or
control flow. Removal must leave no project-owned service running.

Native Arch or Debian wrappers may be built when a concrete installation target needs them, but
they are wrappers around the same application rather than a separate release system. Validate the
installed files and run the same consumer proof on that target. Do not add candidate namespaces,
artifact promotion, audit inventories, or distribution infrastructure unless Bex explicitly asks
for a specific external release operation that requires them.

There is no APT repository. Adding one is not a planned follow-up.

A directly built Debian wrapper is installed with:

```sh
sudo apt install ./overseer_<version>-<release>_amd64.deb
```

Then launch the installed client and run the consumer proof described above.

Run `overseerd` explicitly only when a local daemon is wanted. It stays in the foreground and is
owned by the invoking user. Stop that process before removing its package.
