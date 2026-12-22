#!/usr/bin/env bash
# Build both AppImages against Ubuntu 22.04, independent of the runner's libc.
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C
case ${1:-} in
    x86_64) arch=amd64; cpu=x86_64; mirror=https://archive.ubuntu.com/ubuntu ;;
    arm64) arch=arm64; cpu=aarch64; mirror=https://ports.ubuntu.com/ubuntu-ports ;;
    *) echo "Usage: $0 x86_64|arm64" >&2; exit 2 ;;
esac
triple="$cpu-linux-gnu"
sdk="$PWD/tmp/linux-jammy/$arch"
root="$sdk/sysroot"
mkdir -p "$sdk"

prepare_sysroot() (
    work=$(mktemp -d "$sdk/build.XXXXXXXX")
    trap 'rm -rf -- "$work"' EXIT
    mkdir -p "$work"/{lists/partial,debs/partial,root}
    touch "$work/status"
    for suite in jammy jammy-updates jammy-security; do
        echo "deb [arch=$arch signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] $mirror $suite main universe"
    done > "$work/sources.list"

    # Resolve against an empty package database without installing packages.
    apt=(apt-get -q -o APT::Architecture="$arch" -o Acquire::Languages=none
        -o Acquire::Retries=3 -o APT::Update::Error-Mode=any
        -o Dir::Etc::sourcelist="$work/sources.list" -o Dir::Etc::sourceparts=-
        -o Dir::State::status="$work/status" -o Dir::State::lists="$work/lists"
        -o Dir::Cache="$work" -o Dir::Cache::archives="$work/debs")
    "${apt[@]}" update
    "${apt[@]}" -y --no-install-recommends --download-only install \
        libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libc6-dev libgcc-11-dev

    for deb in "$work/debs/"*.deb; do
        dpkg-deb --extract "$deb" "$work/root"
    done
    # Jammy keeps the dynamic loader and libc under /lib, separate from /usr.
    mkdir -p "$work/sdk/lib" "$work/sdk/usr/"{lib,share}
    mv "$work/root/lib/$triple" "$work/sdk/lib/"
    if [[ $arch == amd64 ]]; then
        mkdir "$work/sdk/lib64"
        ln -s "../lib/$triple/ld-linux-x86-64.so.2" "$work/sdk/lib64/"
    else
        ln -s "$triple/ld-linux-aarch64.so.1" "$work/sdk/lib/"
    fi
    mv "$work/root/usr/include" "$work/sdk/usr/"
    mv "$work/root/usr/lib/$triple" "$work/root/usr/lib/gcc" "$work/sdk/usr/lib/"
    mv "$work/root/usr/share/pkgconfig" "$work/sdk/usr/share/"
    # Absolute links such as libdbus-1.so would resolve against the runner.
    find "$work/sdk/usr/lib/$triple" -maxdepth 1 -type l -lname "/lib/$triple/*" -print0 |
        while IFS= read -r -d '' link; do
            library="$work/sdk$(readlink "$link")"
            test -f "$library"
            ln -srf "$library" "$link"
        done
    mv "$work/sdk" "$root"
)

if [[ ! -d $root ]]; then prepare_sysroot; fi
export CARGO_BUILD_TARGET="$cpu-unknown-linux-gnu"
export PKG_CONFIG_SYSROOT_DIR="$root"
export PKG_CONFIG_LIBDIR="$root/usr/lib/$triple/pkgconfig:$root/usr/share/pkgconfig"
export PKG_CONFIG_PATH='' PKG_CONFIG_ALLOW_CROSS=1
pkg-config --print-errors --exists gtk+-3.0 webkit2gtk-4.1 libsoup-3.0

cat > "$sdk/cc" <<'EOF'
#!/bin/sh
exec clang --target="$CARGO_BUILD_TARGET" --sysroot="$PKG_CONFIG_SYSROOT_DIR" -fuse-ld=lld "$@"
EOF
chmod +x "$sdk/cc"
target=${CARGO_BUILD_TARGET//-/_}
export "CC_$target=$sdk/cc" "AR_$target=llvm-ar"
# With an explicit build target, rustflags apply only to target crates.
# A host-triple linker setting would also change the fingerprints of build
# scripts and proc macros shared by the x86-64 and ARM64 builds.
export CARGO_ENCODED_RUSTFLAGS="-Clinker=$sdk/cc"
export CARGO_PROFILE_RELEASE_STRIP=symbols
desktop-file-validate packaging/linux/fairedit.desktop
./build.sh --release

glibc=$(readelf -V out/fairedit | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tail -1)
echo "Linux $arch requires $glibc"
if ! printf '%s\n' "$glibc" GLIBC_2.35 | sort -VC; then
    echo "The Linux desktop must run with glibc 2.35." >&2
    exit 1
fi
./scripts/package.sh
