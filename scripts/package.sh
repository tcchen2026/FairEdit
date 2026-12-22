#!/usr/bin/env bash
# Local builds and the release job ship the same AppImage.
set -euo pipefail
cd "$(dirname "$0")/.."

arch=$(uname -m)
run=()
if [[ ${CARGO_BUILD_TARGET:-} == aarch64-unknown-linux-gnu && $arch != aarch64 ]]; then
    arch=aarch64
    run=(qemu-aarch64 -L "${PKG_CONFIG_SYSROOT_DIR:?Missing ARM64 sysroot}")
fi
label=$("${run[@]}" ./out/fairedit --version)
version=$(python3 -c 'import json; print(json.load(open("out/payload/manifest.json"))["version"])')
if [[ $label != "FairEdit $version" || $("${run[@]}" ./out/faird --version) != "faird $version" ]]; then
    echo "The desktop, native backend and Linux payload must have the same version." >&2
    exit 1
fi
headers=$(LC_ALL=C readelf --program-headers --dynamic --version-info out/faird)
if [[ "$headers" =~ INTERP|NEEDED|GLIBC_ ]]; then
    echo "Expected a static Linux backend." >&2
    exit 1
fi

python3 -B scripts/appimage.py
cd out/release
image=FairEdit-Linux-${arch/aarch64/arm64}.AppImage
if (( ${#run[@]} )); then
    # QEMU user mode cannot follow the launcher's exec into a foreign ELF
    # without system-wide binfmt registration. Check the extracted payload.
    work=$(mktemp -d)
    trap 'rm -rf -- "$work"' EXIT
    bundle="$PWD/$image"
    (cd "$work" && "${run[@]}" "$bundle" --appimage-extract 'usr/bin/*')
    cmp ../faird "$work/squashfs-root/usr/bin/faird"
    packaged=$("${run[@]}" "$work/squashfs-root/usr/bin/fairedit" --version)
else
    packaged=$("./$image" --appimage-extract-and-run --version)
fi
if [[ $packaged != "$label" ]]; then
    echo "Unexpected application version in $image." >&2
    exit 1
fi
sha256sum "$image" > "$image.sha256"
sha256sum -c "$image.sha256"
