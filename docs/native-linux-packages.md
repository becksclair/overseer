# Native Linux packages

Overseer ships one `overseer` package per native format. Each package contains the Electron desktop
application and the optional `/usr/bin/overseerd` local-daemon command. Neither package contains a
systemd unit, maintainer lifecycle script, tmpfiles entry, or other automatic-start mechanism.
Installing or updating the desktop therefore never starts, restarts, or enables the daemon.

## Immutable release contract

The release-candidate workflow runs on the exact commit on `main` before any release tag exists. It
checks out the private input-region dependency at the commit pinned by the consumer snapshot,
downloads the immutable consumer-validated binary under that full dependency commit, verifies its
attested SHA-256, and inspects it before staging the canonical `linux-package-root` twice. The payload
manifest binds the expected tag, full source commit, package release, and payload digest. Native
publication also requires exact Electron 42.3.0, dependency-commit, artifact-digest, and glibc
compatibility evidence. Missing or mismatched evidence stops before candidate completion.

The candidate builds byte-identical Arch and Debian wrappers plus the Saga service artifact. It
stores those exact bytes, the canonical root archive, checksums, provenance, pinned environment
identities, and a deterministic completion attestation in the private
`overseer-release-candidate/<full-commit>` namespace. The completion attestation is uploaded last.
The guarded promotion workflow re-reads every attested byte before creating `vX.Y.Z`; tag-triggered
workflows then sign, publish, and deploy those bytes without rebuilding them. Failed promotion is
resumed against the same immutable tag and commit rather than moving a tag.

The Arch candidate build runs in a disposable Arch container. Each replica is installed with `pacman -U` and
checked for package ownership, modes, desktop/AppStream metadata, immutable identity, absence of
systemd integration, and absence of a running `overseerd` process. The exact unsigned package is
also sent through Saga's nonmutating forced-command preflight with a preflight-only key, which checks
host authentication, the live package allowlist, and package metadata without signing or changing
the repository. That credential cannot select `publish`; tagged promotion uses a distinct
publish-only key to send the same bytes. Saga owns
package signing, repository database mutation, locking, and rollback. CI does not hold the Arch
signing key and this repository does not contain the publisher or client repository configuration.
The protected release configuration also supplies pinned Saga SSH host-key material; release jobs
never learn publisher identity from the publication connection itself.

The Debian candidate build produces `overseer_<version>-<release>_amd64.deb`, installs it directly in clean
Debian 12 and Ubuntu 24.04 containers, and applies the same lifecycle and identity checks. It also
exercises disposable signing/readback with byte-different valid OpenPGP signatures before candidate
completion. Tagged promotion produces `SHA256SUMS.asc` and an armored detached signature for the
already-proven `.deb`. The protected release workflow owns the Debian signing-key import; the
configured full fingerprint is checked against both the private key and the committed
`overseer-release-key.asc` before signing. These immutable files are published as a
Gitea Generic Package under the full source commit. There is no APT repository, `Release` file, or
client source-list configuration in the initial Debian lane.

## Install and update

Arch clients already enrolled in Bex's private repository install and update normally:

```sh
sudo pacman -Syu overseer
```

Do not add a second repository entry for Overseer. The host-owned repository and client trust
configuration remain authoritative.

For Debian or Ubuntu, download the `.deb`, its `.asc`, `SHA256SUMS`, `SHA256SUMS.asc`, and
`overseer-native-provenance.json` and `overseer-release-key.asc` from the same immutable
source-commit release. Import the Heliasar Debian release public key only after verifying its full
fingerprint is `4145 0592 965C 9E44 B879  9F69 669E 599D 0282 59B8`, then run from the download
directory:

```sh
gpg --show-keys --with-fingerprint overseer-release-key.asc
gpg --import overseer-release-key.asc
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum -c SHA256SUMS
gpg --verify overseer_<version>-<release>_amd64.deb.asc \
  overseer_<version>-<release>_amd64.deb
sudo apt install ./overseer_<version>-<release>_amd64.deb
```

Updating is the same download, verification, and `apt install ./...` sequence with the newer
immutable version. `apt` resolves runtime dependencies but does not discover Overseer updates;
release announcements are the initial update channel. A private APT repository is an optional
future upgrade and is intentionally not implemented.

Run `overseerd` explicitly only when a local daemon is wanted. It stays in the foreground and is
owned by the invoking user. Package removal does not kill user-started processes:

```sh
sudo pacman -R overseer       # Arch
sudo apt remove overseer      # Debian or Ubuntu
```

Stop any explicitly started `overseerd` process before removal or rollback.

## Rollback and key ownership

Arch rollback uses the prior signed package retained by the private repository or local pacman
cache: `sudo pacman -U /var/cache/pacman/pkg/overseer-<prior>.pkg.tar.zst`. Saga's publisher owns
repository rollback; this workflow never edits the database directly.

Debian rollback uses a previously downloaded and re-verified signed `.deb` with
`sudo apt install --allow-downgrades ./overseer_<prior>_amd64.deb`. Generic Package objects are
immutable by full source commit, so rollback publishes no replacement bytes. If a release is bad,
stop announcing it, retain its provenance for audit, and promote a new version or direct users to
the prior immutable package.

Arch signing keys and publisher credentials remain on Saga or in the narrowly scoped SSH release
secret. The Debian release private key and expected fingerprint belong to the protected native
release workflow; only the public key and fingerprint belong in client documentation. Rotating
either trust root requires an explicit overlapping-key transition and updated client instructions,
not an application package hook.
