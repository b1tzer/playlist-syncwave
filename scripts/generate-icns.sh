#!/usr/bin/env bash
# SyncWave 图标资产导出脚本
# build/icon.svg（唯一矢量源）→ build/icon.png(1024) / build/icon.icns / build/icons/ 十规格 PNG
# 用法：bash scripts/generate-icns.sh（需 macOS，iconutil/sips 系统自带）
set -euo pipefail
cd "$(dirname "$0")/.."

echo "🌊 SyncWave 图标资源导出..."

SVG=build/icon.svg
MASTER=build/icon.png
ICONSET_DIR=AppIcon.iconset
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR" "$ICONSET_DIR"' EXIT

CHROME=""
for c in \
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary" \
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"; do
  if [ -x "$c" ]; then
    CHROME="$c"
    break
  fi
done

# 1. 渲染 1024 母版，保留透明通道（图标四周留白必须透明）。
#    首选 Chrome/Edge headless：Blink 完整支持 SVG <filter>（投影与光晕）且可输出透明背景，
#    修复 qlmanage 缩略图把透明背景合成到白底导致 Dock 出现「白环包图标」的问题。
#    qlmanage 支持滤镜但会叠白底，降为后备并仅在确认无白底时才接受；其余渲染器不支持 <filter>。
if [ -n "$CHROME" ] && "$CHROME" --headless=new --disable-gpu --hide-scrollbars \
  --force-color-profile=srgb --default-background-color=00000000 \
  --window-size=1024,1024 --screenshot="$TMP_DIR/icon-master.png" \
  "file://$PWD/$SVG" >/dev/null 2>&1 && [ -s "$TMP_DIR/icon-master.png" ]; then
  cp "$TMP_DIR/icon-master.png" "$MASTER"
  echo "  ✓ Chrome headless 渲染（保留透明通道）"
elif command -v rsvg-convert >/dev/null 2>&1; then
  rsvg-convert -w 1024 -h 1024 "$SVG" -o "$MASTER"
  echo "  ✓ rsvg-convert 渲染（<filter> 支持有限，透明通道保留）"
elif command -v magick >/dev/null 2>&1; then
  magick -background none -density 300 "$SVG" -resize 1024x1024 "$MASTER"
  echo "  ✓ ImageMagick 渲染（<filter> 支持有限，透明通道保留）"
elif qlmanage -t -s 1024 -o "$TMP_DIR" "$SVG" >/dev/null 2>&1 && [ -s "$TMP_DIR/icon.svg.png" ]; then
  cp "$TMP_DIR/icon.svg.png" "$MASTER"
  echo "  ⚠️ qlmanage 渲染（透明背景会合成白底，图标可能出现白环，建议安装 Chrome/rsvg-convert）"
else
  echo "❌ 未找到可用渲染器（Chrome/Edge，或 brew install librsvg）"
  exit 1
fi

# 2. 生成 iconset 十规格 PNG（sips 无损缩放）
mkdir -p "$ICONSET_DIR" build/icons
sips -z 16 16     "$MASTER" --out "$ICONSET_DIR/icon_16x16.png"      >/dev/null
sips -z 32 32     "$MASTER" --out "$ICONSET_DIR/icon_16x16@2x.png"   >/dev/null
sips -z 32 32     "$MASTER" --out "$ICONSET_DIR/icon_32x32.png"      >/dev/null
sips -z 64 64     "$MASTER" --out "$ICONSET_DIR/icon_32x32@2x.png"   >/dev/null
sips -z 128 128   "$MASTER" --out "$ICONSET_DIR/icon_128x128.png"    >/dev/null
sips -z 256 256   "$MASTER" --out "$ICONSET_DIR/icon_128x128@2x.png" >/dev/null
sips -z 256 256   "$MASTER" --out "$ICONSET_DIR/icon_256x256.png"    >/dev/null
sips -z 512 512   "$MASTER" --out "$ICONSET_DIR/icon_256x256@2x.png" >/dev/null
sips -z 512 512   "$MASTER" --out "$ICONSET_DIR/icon_512x512.png"    >/dev/null
cp "$MASTER" "$ICONSET_DIR/icon_512x512@2x.png"

# 3. macOS 原生 iconutil 打包 .icns（electron-builder mac.icon 直接引用）
iconutil -c icns "$ICONSET_DIR" -o build/icon.icns

# 4. 整理十规格 PNG 供 Windows/Linux/站点等场景取用
cp "$ICONSET_DIR"/* build/icons/

echo "🎉 已输出 build/icon.png、build/icon.icns 与 build/icons/*.png（10 规格）"
