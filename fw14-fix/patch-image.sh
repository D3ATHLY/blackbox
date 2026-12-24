#!/usr/bin/env bash
# Swap lapy.elf + lapy-manifest.json inside BlackBox's PPSA11453.exfat image.
# Needs root and exfat-fuse (e.g. Debian/Ubuntu: apt install exfat-fuse exfatprogs).
# Usage: sudo ./patch-image.sh <BlackBox-2.1.7.exfat> <output.exfat>
set -euo pipefail

SRC="${1:?source exfat image}"
DST="${2:?output exfat image}"
HERE="$(cd "$(dirname "$0")" && pwd)"
HELPER="${HELPER:-$HERE/out/lapy.elf}"
MANIFEST="${MANIFEST:-$HERE/out/lapy-manifest.json}"

[ -f "$HELPER" ] || { echo "missing $HELPER (run build-helper.sh first)"; exit 1; }
[ -f "$MANIFEST" ] || { echo "missing $MANIFEST (run build-helper.sh first)"; exit 1; }

WORK="$(mktemp -d)"
cp "$SRC" "$DST"
MNT="$WORK/mnt"
mkdir -p "$MNT"
trap 'umount "$MNT" 2>/dev/null || true; losetup -D 2>/dev/null || true; rm -rf "$WORK"' EXIT

mount -t exfat-fuse -o loop,rw "$DST" "$MNT"
cp "$HELPER" "$MNT/lapy.elf"
cp "$MANIFEST" "$MNT/lapy-manifest.json"
sync
umount "$MNT"
losetup -D 2>/dev/null || true
fsck.exfat -n "$DST"
echo "Patched image written to $DST"
