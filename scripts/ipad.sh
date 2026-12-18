#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
mode=${1:-build}
device=${2:-${OVERSEER_IPAD_DEVICE:-Skadi}}
build="$PWD/dist/ipad/build"
version=$(bun -e 'console.log(require("./package.json").version)')
build_number=$(bun -e 'const [M,m,p]=require("./package.json").version.split(".").map(Number); console.log(1+M*1000000+m*1000+p)')
bundle=$(bun -e 'console.log(require("./apps/android/capacitor.config.json").appId)')

case "$mode" in
  build|install) ;;
  *) echo 'Usage: bun run ios:build or bun run ios:install [device]' >&2; exit 2 ;;
esac

team=${OVERSEER_APPLE_TEAM:-}
if [[ -z "$team" ]]; then
  count=$(security find-identity -v -p codesigning | grep -c '"Apple Development:' || true)
  if [[ "$count" != 1 ]]; then
    echo 'Choose a development team with OVERSEER_APPLE_TEAM and check Xcode signing.' >&2
    exit 1
  fi
  team=$(security find-certificate -c 'Apple Development:' -p | openssl x509 -noout -subject -nameopt sep_multiline | awk -F= '/^ +OU=/{print $2}')
fi
[[ "$team" =~ ^[A-Z0-9]{10}$ ]] || { echo 'Set OVERSEER_APPLE_TEAM to the Xcode team ID.' >&2; exit 1; }

bun run ios:sync
arcore_ios_key=$(bun --no-env-file run scripts/release-config.ts --optional OVERSEER_ARCORE_IOS_API_KEY)
xcconfig_dir=$(mktemp -d "${TMPDIR:-/tmp}/overseer-ipad-arcore.XXXXXX")
trap 'rm -rf "$xcconfig_dir"' EXIT INT TERM
chmod 700 "$xcconfig_dir"
xcconfig_file="$xcconfig_dir/arcore.xcconfig"
(umask 077 && printf 'OVERSEER_ARCORE_IOS_API_KEY = %s\n' "$arcore_ios_key" > "$xcconfig_file")

destination='generic/platform=iOS'
if [[ "$mode" == install ]]; then destination="platform=iOS,name=$device"; fi
xcodebuild -quiet -project apps/android/ios/App/App.xcodeproj -scheme App \
  -configuration Debug -destination "$destination" -derivedDataPath "$build" \
  -xcconfig "$xcconfig_file" \
  -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
  "DEVELOPMENT_TEAM=$team" "MARKETING_VERSION=$version" "CURRENT_PROJECT_VERSION=$build_number" build
app="$build/Build/Products/Debug-iphoneos/App.app"
codesign --verify --deep --strict "$app"
if [[ "$mode" == install ]]; then
  xcrun devicectl device install app --device "$device" "$app"
  xcrun devicectl device process launch --device "$device" --terminate-existing "$bundle"
fi
