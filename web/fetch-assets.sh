#!/bin/sh
# The v86 engine and the BusyBox image, ~16 MB. Not committed: they are build
# artifacts, and git is the wrong place for them.
set -e
cd "$(dirname "$0")"
mkdir -p v86
npm pack v86@0.5.445 >/dev/null
tar -xzf v86-0.5.445.tgz
cp package/build/libv86.js package/build/v86.wasm v86/
rm -rf package v86-0.5.445.tgz
for f in bios/seabios.bin bios/vgabios.bin images/linux4.iso; do
  curl -sL -o "v86/$(basename "$f")" "https://copy.sh/v86/$f"
done
# The BusyBox machine (IMAGES.busybox): our build, from pinned sources
# (vibeos-landing scripts/busybox; its source is listed in busybox-1/SOURCES.txt
# on the same CDN). linux4.iso above stays for a tab still on the old page.
BUSYBOX_ISO_SHA256=f3e6230f6b5ba8db68e9a12fd103be8ac194881055a5994b5f34144a1a17ffc3
curl -sfL -o v86/vibeos-busybox-1.iso https://d3je35hqch090t.cloudfront.net/busybox-1/vibeos-busybox.iso
echo "$BUSYBOX_ISO_SHA256  v86/vibeos-busybox-1.iso" | shasum -a 256 -c - >/dev/null || {
  echo "v86/vibeos-busybox-1.iso does not match its pinned sha256" >&2; rm -f v86/vibeos-busybox-1.iso; exit 1; }
echo "v86 assets ready in ./v86"
