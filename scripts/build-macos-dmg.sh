#!/bin/bash
# 生成可分发的 macOS DMG（双击挂载后把 LibreTV.app 拖进「应用程序」）
#
# 前置：先执行 scripts/build-macos-app.sh 产出 LibreTV.app
# 依赖：brew install create-dmg
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT_DIR/LibreTV.app"
VERSION="${1:-1.0.0}"
OUT_DIR="$ROOT_DIR/dist"
STAGE="$(mktemp -d)"
DMG="$OUT_DIR/LibreTV-$VERSION-arm64.dmg"

if [ ! -d "$APP_DIR" ]; then
  echo "缺少 $APP_DIR，请先执行 scripts/build-macos-app.sh" >&2
  exit 1
fi
if ! command -v create-dmg >/dev/null 2>&1; then
  echo "缺少 create-dmg，请执行：brew install create-dmg" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
rm -f "$DMG"
ditto "$APP_DIR" "$STAGE/LibreTV.app"

create-dmg --volname "LibreTV" --window-size 520 400 --icon-size 110 \
  --icon "LibreTV.app" 180 170 --app-drop-link 480 170 "$DMG" "$STAGE"
rm -rf "$STAGE"

# 校验：DMG 里的 app 签名必须有效，否则对方会看到「已损坏，无法打开」
# 挂载点用制表符切分取最后一列：卷名可能带空格（如 /Volumes/LibreTV 1），
# 用空格切会把路径截断，验到的是别的卷。
MOUNT_POINT="$(hdiutil attach -nobrowse -readonly "$DMG" | awk -F'\t' '/\/Volumes\// {print $NF; exit}')"
if [ -z "$MOUNT_POINT" ]; then
  echo "挂载 DMG 失败" >&2
  exit 1
fi
codesign --verify --deep --strict "$MOUNT_POINT/LibreTV.app"
hdiutil detach "$MOUNT_POINT" -quiet -force

echo ""
echo "已生成：$DMG"
ls -lh "$DMG" | awk '{print "  大小：" $5}'
shasum -a 256 "$DMG" | awk '{print "  SHA256：" $1}'
