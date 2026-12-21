#!/bin/bash
set -euo pipefail
[[ "$(uname -s)" == Darwin ]] || { echo "Build on macOS"; exit 1; }
BASE="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
[[ "$("$NODE" -p 'Number(process.versions.node.split(".")[0])>=22')" == true ]] || { echo "Node 22+ required"; exit 1; }
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
INSTALL="$STAGE/root/Library/Application Support/Swish Agent"
mkdir -p "$INSTALL/agent" "$BASE/dist" "$STAGE/root/Applications"
cp "$NODE" "$INSTALL/node"
cp "$BASE"/agent/*.js "$INSTALL/agent/"
cp "$BASE"/packaging/{standalone,setup-agent}.js "$INSTALL/"
cp "$BASE/packaging/Swish Agent Setup.command" "$STAGE/root/Applications/Swish Agent Setup.command"
chmod 755 "$STAGE/root/Applications/Swish Agent Setup.command"
/usr/bin/clang -O2 -Wall -Wextra "$BASE/native/rename-exclusive.c" -o "$INSTALL/swish-rename-exclusive"
/usr/bin/swiftc "$BASE/native/VisionOCR.swift" -O -framework Vision -framework AVFoundation -framework CoreGraphics -o "$INSTALL/vision-ocr"
chmod 755 "$INSTALL/node" "$INSTALL/swish-rename-exclusive"
VERSION=1.0.2
ARCH="$("$NODE" -p process.arch)"
ARGS=(--root "$STAGE/root" --identifier com.swishbreaks.agent --version "$VERSION" --install-location /)
if [[ -n "${SWISH_INSTALLER_IDENTITY:-}" ]]; then ARGS+=(--sign "$SWISH_INSTALLER_IDENTITY"); fi
/usr/bin/pkgbuild "${ARGS[@]}" "$BASE/dist/Swish-Agent-$ARCH-dev2.pkg"
echo "Pilot package created; setup must run as the logged-in studio user. Production signing/notarization is not performed unless configured separately."
