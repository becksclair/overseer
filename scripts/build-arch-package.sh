#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
  echo 'usage: build-arch-package.sh --root PATH --output PATH --version X.Y.Z --release N --source-commit SHA --release-tag vX.Y.Z' >&2
  exit 2
}

release_root=
output_dir=
version=
package_release=
source_commit=
release_tag=
while (( $# )); do
  case "$1" in
    --root) release_root=${2:-}; shift 2 ;;
    --output) output_dir=${2:-}; shift 2 ;;
    --version) version=${2:-}; shift 2 ;;
    --release) package_release=${2:-}; shift 2 ;;
    --source-commit) source_commit=${2:-}; shift 2 ;;
    --release-tag) release_tag=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done

[[ -d "$release_root" && -n "$output_dir" ]] || usage
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || usage
[[ "$package_release" =~ ^[1-9][0-9]*$ ]] || usage
[[ "$source_commit" =~ ^[0-9a-f]{40}$ ]] || usage
[[ "$release_tag" == "v$version" ]] || usage
[[ "${SOURCE_DATE_EPOCH:-}" =~ ^[1-9][0-9]*$ ]] || { echo 'SOURCE_DATE_EPOCH must be a positive integer' >&2; exit 1; }

project_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
release_root=$(cd -- "$release_root" && pwd -P)
command -v bun >/dev/null 2>&1 || { echo 'missing prerequisite: bun' >&2; exit 1; }
bun run --cwd "$project_root" release:native:validate \
  --root "$release_root" --version "$version" --source-commit "$source_commit" \
  --release-tag "$release_tag" --package-release "$package_release"
mkdir -p -- "$output_dir"
output_dir=$(cd -- "$output_dir" && pwd -P)
case "$output_dir/" in
  "$project_root/dist/native/arch/"*) ;;
  *) echo 'Arch package output must be below dist/native/arch' >&2; exit 1 ;;
esac

runtime=${CONTAINER_RUNTIME:-docker}
command -v "$runtime" >/dev/null 2>&1 || { echo "missing container runtime: $runtime" >&2; exit 1; }
image=$(bun -e 'import inputs from "./packaging/arch/build-environment.json"; process.stdout.write(inputs.image)' --cwd "$project_root")
repository_snapshot=$(bun -e 'import inputs from "./packaging/arch/build-environment.json"; process.stdout.write(inputs.repositorySnapshot)' --cwd "$project_root")
[[ "$image" =~ ^archlinux@sha256:[0-9a-f]{64}$ ]] || { echo 'Arch build image must be digest-pinned' >&2; exit 1; }
[[ "$repository_snapshot" =~ ^[0-9]{4}/[0-9]{2}/[0-9]{2}$ ]] || { echo 'Arch repository snapshot must be YYYY/MM/DD' >&2; exit 1; }

"$runtime" run --rm \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  -e VERSION="$version" -e PACKAGE_RELEASE="$package_release" \
  -e SOURCE_COMMIT="$source_commit" -e RELEASE_TAG="$release_tag" \
  -e SOURCE_DATE_EPOCH -e ARCH_REPOSITORY_SNAPSHOT="$repository_snapshot" \
  -v "$project_root:/workspace:ro" \
  -v "$release_root:/release:ro" \
  -v "$output_dir:/output" \
  "$image" bash -Eeuo pipefail -c '
    printf "Server = https://archive.archlinux.org/repos/%s/\$repo/os/\$arch\n" "$ARCH_REPOSITORY_SNAPSHOT" > /etc/pacman.d/mirrorlist
    pacman -Syu --noconfirm --needed namcap desktop-file-utils appstream jq procps-ng
    install -d -m 0755 /build
    cp /workspace/packaging/arch/PKGBUILD /build/PKGBUILD
    sed -i "s/^pkgver=.*/pkgver=$VERSION/; s/^pkgrel=.*/pkgrel=$PACKAGE_RELEASE/" /build/PKGBUILD
    useradd --create-home build
    chown -R build:build /build
    cd /build
    runuser -u build -- env OVERSEER_RELEASE_ROOT=/release makepkg --noconfirm --cleanbuild --nodeps --noprogressbar
    package_path=$(find /build -maxdepth 1 -type f -name "overseer-${VERSION}-${PACKAGE_RELEASE}-x86_64.pkg.tar.zst" -print -quit)
    test -n "$package_path"
    namcap /build/PKGBUILD "$package_path"
    test -z "$(pgrep -x overseerd || true)"
    pacman -U --noconfirm --needed "$package_path"
    test -z "$(pgrep -x overseerd || true)"
    pacman -Qkk overseer
    test -x /usr/bin/overseer
    test -L /usr/bin/overseerd
    test "$(readlink /usr/bin/overseerd)" = ../lib/overseer/overseerd
    test -x /usr/lib/overseer/overseerd
    runuser -u build -- env ELECTRON_RUN_AS_NODE=1 OVERSEER_CONTROL_TOKEN=package-validation \
      /usr/bin/overseer -e "const addon=require(\"/usr/lib/overseer/electron/resources/electron-wayland-clickthrough.linux-x64-gnu.node\"); if(process.versions.electron!==\"42.3.0\"||typeof addon.bootstrapStatus!==\"function\"||typeof addon.setInputRegion!==\"function\") process.exit(1)"
    test "$(stat -c %a /usr/lib/overseer/electron/chrome-sandbox)" = 4755
    desktop-file-validate /usr/share/applications/com.heliasar.overseer.desktop
    appstreamcli validate --no-net /usr/share/metainfo/com.heliasar.overseer.metainfo.xml
    test ! -e /usr/lib/systemd/system/overseerd.service
    test ! -e /etc/systemd/system/overseerd.service
    jq -e --arg version "$VERSION" --arg tag "$RELEASE_TAG" --arg commit "$SOURCE_COMMIT" --argjson release "$PACKAGE_RELEASE" \
      ".schemaVersion == 2 and .nativePackage.version == \$version and .nativePackage.releaseTag == \$tag and .nativePackage.sourceCommit == \$commit and .nativePackage.packageRelease == \$release" \
      /usr/lib/overseer/release.json >/dev/null
    cp -- "$package_path" /output/
    chown "$HOST_UID:$HOST_GID" "/output/$(basename "$package_path")"
    pacman -Rns --noconfirm overseer
    ! pacman -Q overseer
    test ! -e /usr/bin/overseer
    test ! -e /usr/bin/overseerd
    test ! -e /usr/lib/overseer
  '
