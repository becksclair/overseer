#!/bin/bash
# Build the simulator probe in a separate bundle so it cannot change a real enrollment.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
bun run ios:sync
mkdir -p dist
work=$(mktemp -d "$PWD/dist/camera-location.XXXXXX")
cp -R apps/android/ios "$work/"
app="$work/ios/App/App"
cat apps/android/ios/Tests/CameraLocationSimulator.swift >> "$app/LiveCameraSession.swift"
sed -i '' '/window?.makeKeyAndVisible()/a\
    Task { try! await LiveCameraSession.testCallLocation() }
' "$app/SceneDelegate.swift"
xcodebuild -quiet -project "$work/ios/App/App.xcodeproj" -scheme App \
  -configuration Debug -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$PWD/dist/camera-location-build" PRODUCT_BUNDLE_IDENTIFIER=com.heliasar.overseer.cameraqa build
echo "$PWD/dist/camera-location-build/Build/Products/Debug-iphonesimulator/App.app"
