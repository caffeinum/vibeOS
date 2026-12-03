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
# (vibeos-landing scripts/busybox; its source is listed in busybox-2/SOURCES.txt
# on the same CDN). linux4.iso above stays for a tab still on the old page.
BUSYBOX_ISO_SHA256=97e4d67a424191e3b390b1643c25ddfdae94f58243e274247ccf486ea4c5ec17
curl -sfL -o v86/vibeos-busybox-2.iso https://d3je35hqch090t.cloudfront.net/busybox-2/vibeos-busybox.iso
echo "$BUSYBOX_ISO_SHA256  v86/vibeos-busybox-2.iso" | shasum -a 256 -c - >/dev/null || {
  echo "v86/vibeos-busybox-2.iso does not match its pinned sha256" >&2; rm -f v86/vibeos-busybox-2.iso; exit 1; }
echo "v86 assets ready in ./v86"
