#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
mkdir -p dist
work=$(mktemp -d "$PWD/dist/admin-preview.XXXXXX")
mkdir -p "$work/Sources/AdminPreview" "$work/Tests/AdminPreviewTests"
cp apps/android/ios/App/App/{OwnerTrackModel,OwnerTrackOverlayView,OwnerFaceCounter}.swift "$work/Sources/AdminPreview/"
cp apps/android/ios/Tests/OwnerTrackViewTests.swift "$work/Tests/AdminPreviewTests/"
cat > "$work/Package.swift" <<'EOF'
// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "AdminPreview",
  platforms: [.iOS(.v17)],
  products: [.library(name: "AdminPreview", targets: ["AdminPreview"])],
  targets: [
    .target(name: "AdminPreview"),
    .testTarget(name: "AdminPreviewTests", dependencies: ["AdminPreview"])
  ]
)
EOF
cd "$work"
xcodebuild test -scheme AdminPreview \
  -destination "${1:-platform=iOS Simulator,name=iPad (A16)}" \
  -parallel-testing-enabled NO -derivedDataPath "$work/DerivedData" CODE_SIGNING_ALLOWED=NO
