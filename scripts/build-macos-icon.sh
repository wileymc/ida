#!/bin/sh
# Rebuild both checked-in Tauri resources after editing Ida.icon in Icon Composer.
set -eu
cd "$(dirname "$0")/../src-tauri"
out=$(mktemp -d)
trap 'rm -r "$out"' EXIT
xcrun actool icons/Ida.icon --compile "$out" --platform macosx --target-device mac \
  --minimum-deployment-target 10.15 --app-icon Ida \
  --output-partial-info-plist "$out/Info.plist" --output-format human-readable-text
test "$(plutil -extract CFBundleIconName raw Info.plist)" = "$(plutil -extract CFBundleIconName raw "$out/Info.plist")"
cp "$out/Assets.car" icons/Assets.car
cp "$out/Ida.icns" icons/icon.icns
