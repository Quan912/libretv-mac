#!/bin/zsh
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT_DIR/LibreTV.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

CLANG_MODULE_CACHE_PATH="/private/tmp/libretv-clang-module-cache" \
  clang -fobjc-arc -framework Cocoa "$ROOT_DIR/macos/LibreTVLauncher.m" -o "$MACOS_DIR/LibreTV"

SOURCE_ICON="$ROOT_DIR/public/icons/icon-512.png"
# sips produces a valid multi-resolution ICNS directly. This avoids an
# iconutil issue on recent macOS versions when generating temporary iconsets.
sips -s format icns "$SOURCE_ICON" --out "$RESOURCES_DIR/LibreTV.icns" >/dev/null
cat > "$CONTENTS_DIR/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleDisplayName</key><string>LibreTV</string>
  <key>CFBundleExecutable</key><string>LibreTV</string>
  <key>CFBundleIconFile</key><string>LibreTV</string>
  <key>CFBundleIdentifier</key><string>org.libretv.local-launcher</string>
  <key>CFBundleName</key><string>LibreTV</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
printf 'APPL????' > "$CONTENTS_DIR/PkgInfo"
codesign --force --sign - "$APP_DIR" >/dev/null

echo "已生成：$APP_DIR"
