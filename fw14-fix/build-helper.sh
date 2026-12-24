#!/usr/bin/env bash
# Rebuild BlackBox's exact-title Lapy one-shot helper with a 14.00-capable SDK.
# Usage: ./build-helper.sh [TITLE]   (default TITLE=PPSA11453)
set -euo pipefail

TITLE="${1:-PPSA11453}"
LAPY_REPO="https://github.com/BlackBearRevived/ps5-lapy-bootstrap.git"
LAPY_COMMIT="57fcc19b7f57e46c823d6f2a6c6233ebf3288079"
PS5LOG_URL="https://raw.githubusercontent.com/mpereiraesaa/ps5-agc-gears/1ae1f9182abd2770c131b97419034fb85173c2dc/native/ps5log/ps5log.h"
PS5LOG_SHA256="394af67d0f8b60b3335deb53396e52855ea2daa50ca914a456ea7663f48900c6"
SDK_VERSION="v0.50"

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
cd "$WORK"

echo "[1/5] PS5 Payload SDK $SDK_VERSION"
curl -fsSL -o sdk.zip "https://github.com/ps5-payload-dev/sdk/releases/download/${SDK_VERSION}/ps5-payload-sdk.zip"
python3 -m zipfile -e sdk.zip sdk
chmod -R +x sdk/ps5-payload-sdk

echo "[2/5] Lapy owned-root source @ $LAPY_COMMIT"
git clone -q "$LAPY_REPO" lapy
git -C lapy checkout -q "$LAPY_COMMIT"

echo "[3/5] ps5log/1 header"
mkdir -p ps5log
curl -fsSL -o ps5log/ps5log.h "$PS5LOG_URL"
echo "${PS5LOG_SHA256}  ps5log/ps5log.h" | sha256sum -c -

echo "[4/5] Building one-shot helper for $TITLE"
PS5_PAYLOAD_SDK="$WORK/sdk/ps5-payload-sdk" \
  make -C lapy owned-helper TARGET_TITLE="$TITLE" LOGGING_CLIENT="$WORK/ps5log"

OUT="lapy/build/owned_root_helper-${TITLE}"
echo "[5/5] Result"
cat "$OUT/lapy-manifest.json"
mkdir -p "$HERE/out"
cp "$OUT/lapy.elf" "$OUT/lapy-manifest.json" "$HERE/out/"
echo "Copied lapy.elf and lapy-manifest.json to $HERE/out/"
