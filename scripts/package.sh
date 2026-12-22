#!/usr/bin/env bash
# Local builds and the release job ship the same AppImage.
set -euo pipefail
cd "$(dirname "$0")/.."

label=$(./out/fairedit --version)
if [[ $label != "FairEdit "* || $(./out/faird --version) != "faird ${label#FairEdit }" ]]; then
    echo "Desktop and native backend versions differ. Rebuild the whole package." >&2
    exit 1
fi
headers=$(LC_ALL=C readelf --program-headers --dynamic --version-info out/faird)
if [[ "$headers" =~ INTERP|NEEDED|GLIBC_ ]]; then
    echo "Expected a static Linux backend." >&2
    exit 1
fi

python3 -B scripts/appimage.py
cd out/release
arch=$(uname -m)
image=FairEdit-Linux-${arch/aarch64/arm64}.AppImage
# Exercise the packaged launcher even on build hosts without FUSE.
packaged=$("./$image" --appimage-extract-and-run --version)
if [[ $packaged != "$label" ]]; then
    echo "Unexpected application version in $image." >&2
    exit 1
fi
sha256sum "$image" > "$image.sha256"
sha256sum -c "$image.sha256"
