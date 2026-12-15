#!/usr/bin/env bash
# Capture App Store screenshots from the iOS Simulator (macOS with Xcode 26+).
#
# Builds the Debug app, boots an iPhone 6.9" and an iPad 13" simulator with a
# clean status bar, then waits while you sign in to the App Review demo account
# and open each screen. Press Enter to save a screenshot; type q to move on.
# Use generated or stock photos only, never customer media.
#
# Usage: scripts/ios-screenshots.sh [output-dir]
set -euo pipefail

out="${1:-build/app-store-screenshots}"
root="$(cd "$(dirname "$0")/.." && pwd)"
iphone="${IPHONE_SIMULATOR:-iPhone 17 Pro Max}"
ipad="${IPAD_SIMULATOR:-iPad Pro 13-inch (M5)}"
bundle="com.useacloud.app.dev"

cd "$root/apps/ios"
xcodegen generate
xcodebuild -project BackupClient.xcodeproj -scheme BackupClient -sdk iphonesimulator \
  -configuration Debug -derivedDataPath "$root/build/screenshots-dd" CODE_SIGNING_ALLOWED=NO build
app="$(find "$root/build/screenshots-dd/Build/Products/Debug-iphonesimulator" -maxdepth 1 -name '*.app' | head -n 1)"

capture() {
  local device="$1" folder="$2" n=1
  xcrun simctl boot "$device" 2>/dev/null || true
  xcrun simctl bootstatus "$device" -b
  xcrun simctl status_bar "$device" override --time 9:41 --dataNetwork wifi --wifiBars 3 \
    --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100
  xcrun simctl install "$device" "$app"
  xcrun simctl launch "$device" "$bundle" >/dev/null
  mkdir -p "$out/$folder"
  echo "== $device: open a screen, then press Enter to capture (q then Enter to finish)"
  while read -r answer; do
    [ "$answer" = "q" ] && break
    xcrun simctl io "$device" screenshot --type=png "$out/$folder/$(printf '%02d' "$n").png"
    echo "saved $out/$folder/$(printf '%02d' "$n").png"; n=$((n + 1))
  done
  xcrun simctl status_bar "$device" clear
}

capture "$iphone" iphone-6.9
capture "$ipad" ipad-13
echo "Done. Check sizes: iPhone 1320x2868, iPad 2064x2752 (portrait)."
