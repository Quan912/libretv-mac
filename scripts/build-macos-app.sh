#!/bin/bash
# 构建自包含的 LibreTV.app（macOS）
#
# 产物结构：
#   LibreTV.app/Contents/MacOS/LibreTV        —— WKWebView 原生壳
#   LibreTV.app/Contents/Resources/node/bin/node —— 内置官方 Node 运行时
#   LibreTV.app/Contents/Resources/app/       —— Next.js standalone 产物
#
# 打包后的应用不依赖本机安装的 Node，也不依赖源码目录：拷到别的 Mac 也能跑。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT_DIR/LibreTV.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

NODE_VERSION="22.20.0"
NODE_CACHE="${HOME}/.cache/libretv-node"
NODE_TARBALL="node-v${NODE_VERSION}-darwin-arm64.tar.gz"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}"
NODE_EXTRACTED="$NODE_CACHE/node-v${NODE_VERSION}-darwin-arm64"

echo "==> 1/7 构建 Next.js standalone 产物"
cd "$ROOT_DIR"
DOCKER_BUILD=1 npm run build

echo "==> 2/7 准备内置 Node 运行时（v${NODE_VERSION}）"
mkdir -p "$NODE_CACHE"
if [ ! -x "$NODE_EXTRACTED/bin/node" ]; then
  if [ ! -f "$NODE_CACHE/$NODE_TARBALL" ]; then
    curl -fL --retry 3 --connect-timeout 20 -o "$NODE_CACHE/$NODE_TARBALL" "$NODE_URL"
  fi
  rm -rf "$NODE_EXTRACTED"
  tar -xzf "$NODE_CACHE/$NODE_TARBALL" -C "$NODE_CACHE"
fi
"$NODE_EXTRACTED/bin/node" --version

echo "==> 3/7 组装应用包"
# 上一次打包的包可能是只读的，先恢复可写才能删掉
chmod -R u+w "$APP_DIR" 2>/dev/null || true
rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

mkdir -p "$RESOURCES_DIR/node/bin"
cp "$NODE_EXTRACTED/bin/node" "$RESOURCES_DIR/node/bin/node"
chmod +x "$RESOURCES_DIR/node/bin/node"

mkdir -p "$RESOURCES_DIR/app"
rsync -a --delete "$ROOT_DIR/.next/standalone/" "$RESOURCES_DIR/app/"
# Next 的 standalone 产物会把项目根目录的 .env 一起带出来，
# 里面带着 PASSWORD —— 绝不能随应用分发到别人的电脑上，应用必须用用户自己的 config.env。
rm -f "$RESOURCES_DIR/app/.env" "$RESOURCES_DIR/app/.env.local" "$RESOURCES_DIR/app/.env.production"
mkdir -p "$RESOURCES_DIR/app/.next"
rsync -a --delete "$ROOT_DIR/.next/static/" "$RESOURCES_DIR/app/.next/static/"
rsync -a --delete "$ROOT_DIR/public/" "$RESOURCES_DIR/app/public/"

echo "==> 4/7 编译原生壳"
CLANG_MODULE_CACHE_PATH="/private/tmp/libretv-clang-module-cache" \
  clang -fobjc-arc -framework Cocoa -framework WebKit \
  "$ROOT_DIR/macos/LibreTVLauncher.m" -o "$MACOS_DIR/LibreTV"

echo "==> 5/7 生成图标"
SOURCE_ICON="$ROOT_DIR/public/icons/icon-512.png"
# sips produces a valid multi-resolution ICNS directly. This avoids an
# iconutil issue on recent macOS versions when generating temporary iconsets.
sips -s format icns "$SOURCE_ICON" --out "$RESOURCES_DIR/LibreTV.icns" >/dev/null

echo "==> 6/7 写入 Info.plist"
cat > "$CONTENTS_DIR/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleDisplayName</key><string>LibreTV</string>
  <key>CFBundleExecutable</key><string>LibreTV</string>
  <key>CFBundleIconFile</key><string>LibreTV</string>
  <key>CFBundleIdentifier</key><string>org.libretv.desktop</string>
  <key>CFBundleName</key><string>LibreTV</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <!-- 应用内的 WebView 走 http://127.0.0.1:<port>，需放行本地明文 HTTP -->
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key><true/>
    <key>NSExceptionDomains</key>
    <dict>
      <key>127.0.0.1</key>
      <dict>
        <key>NSExceptionAllowsInsecureHTTPLoads</key><true/>
        <key>NSIncludesSubdomains</key><true/>
      </dict>
      <key>localhost</key>
      <dict>
        <key>NSExceptionAllowsInsecureHTTPLoads</key><true/>
        <key>NSIncludesSubdomains</key><true/>
      </dict>
    </dict>
  </dict>
</dict></plist>
PLIST
printf 'APPL????' > "$CONTENTS_DIR/PkgInfo"

echo "==> 7/7 签名（ad-hoc）并清理隔离属性"
# 运行时 Next 会往 .next/server/route-cache 写 ISR 缓存，这些文件会破坏签名封印，
# 被打包分发后 Gatekeeper 会判定「已损坏，无法打开」—— 打包前先清干净
rm -rf "$RESOURCES_DIR/app/.next/server/route-cache"
codesign --force --deep --sign - "$APP_DIR" >/dev/null 2>&1
xattr -dr com.apple.quarantine "$APP_DIR" 2>/dev/null || true
# 服务端资源目录设为只读：运行时无法再往包内写入，封印长期有效
chmod -R a-w "$RESOURCES_DIR/app"
# 签名自检：封印一旦被破坏就直接失败，避免把「已损坏」的包发出去
codesign --verify --deep --strict "$APP_DIR"

echo ""
echo "已生成：$APP_DIR"
du -sh "$APP_DIR"
echo "  运行时: $("$RESOURCES_DIR/node/bin/node" --version)"
echo "  服务端: $(ls "$RESOURCES_DIR/app/server.js" 2>/dev/null && echo "server.js ok")"
echo ""
echo "使用：把 LibreTV.app 拖进「应用程序」，或直接双击运行。"
