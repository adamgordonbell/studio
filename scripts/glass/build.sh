#!/bin/bash
# Build Glass.app into ~/Applications and sign it with the "Glass Local Signing" certificate (login keychain), so
# the Screen Recording permission granted once survives rebuilds (macOS keys it on bundle id + certificate; an ad-hoc
# signature is the binary's hash and would need granting again after every build).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app="$HOME/Applications/Glass.app"
mkdir -p "$app/Contents/MacOS"
swiftc -O "$here/glass.swift" -o "$app/Contents/MacOS/glass"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.adam.glass</string>
<key>CFBundleName</key><string>Glass</string>
<key>CFBundleExecutable</key><string>glass</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>NSScreenCaptureUsageDescription</key><string>Measure how frames reach the screen.</string>
</dict></plist>
PLIST
if security find-identity -p codesigning | grep -q "Glass Local Signing"; then
  codesign -s "Glass Local Signing" --force "$app"
else
  echo "⚠ no 'Glass Local Signing' certificate: ad-hoc signing (Screen Recording must be granted again after each build)"
  codesign -s - --force "$app"
fi
echo "built $app"
