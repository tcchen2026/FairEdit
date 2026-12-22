#!/usr/bin/env bash
# Cross-compile on x86-64 using Ubuntu's ARM64 libraries in a private sysroot.
set -euo pipefail
cd "$(dirname "$0")/.."
sdk="$PWD/tmp/linux-arm64"
root="$sdk/sysroot"
mkdir -p "$sdk"

prepare_sysroot() (
    work=$(mktemp -d "$sdk/build.XXXXXXXX")
    trap 'rm -rf -- "$work"' EXIT
    mkdir -p "$work"/{lists/partial,debs/partial,root}
    touch "$work/status"
    for suite in noble noble-updates noble-security; do
        echo "deb [arch=arm64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://ports.ubuntu.com/ubuntu-ports $suite main universe"
    done > "$work/arm64.list"

    # Resolve dependencies against an empty ARM64 package database. Never
    # install foreign packages or change the runner's apt sources.
    apt=(apt-get -q -o APT::Architecture=arm64 -o Acquire::Languages=none
        -o Acquire::Retries=3 -o APT::Update::Error-Mode=any
        -o Dir::Etc::sourcelist="$work/arm64.list" -o Dir::Etc::sourceparts=-
        -o Dir::State::status="$work/status" -o Dir::State::lists="$work/lists"
        -o Dir::Cache="$work" -o Dir::Cache::archives="$work/debs")
    "${apt[@]}" update
    "${apt[@]}" -y --no-install-recommends --download-only install \
        libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libc6-dev libgcc-13-dev

    for deb in "$work/debs/"*.deb; do
        dpkg-deb --extract "$deb" "$work/root"
    done
    # Keep only the linker inputs, headers and pkg-config metadata.
    mkdir -p "$work/sdk/usr/"{lib,share}
    mv "$work/root/usr/include" "$work/sdk/usr/"
    mv "$work/root/usr/lib/"{aarch64-linux-gnu,gcc,ld-linux-aarch64.so.1} "$work/sdk/usr/lib/"
    mv "$work/root/usr/share/pkgconfig" "$work/sdk/usr/share/"
    ln -s usr/lib "$work/sdk/lib"
    mv "$work/sdk" "$root"
)

if [[ ! -d $root ]]; then prepare_sysroot; fi
export CARGO_BUILD_TARGET=aarch64-unknown-linux-gnu
export PKG_CONFIG_SYSROOT_DIR="$root"
export PKG_CONFIG_LIBDIR="$root/usr/lib/aarch64-linux-gnu/pkgconfig:$root/usr/share/pkgconfig"
export PKG_CONFIG_PATH='' PKG_CONFIG_ALLOW_CROSS=1
pkg-config --print-errors --exists gtk+-3.0 webkit2gtk-4.1 libsoup-3.0

cat > "$sdk/cc" <<'EOF'
#!/bin/sh
exec clang --target=aarch64-linux-gnu --sysroot="$PKG_CONFIG_SYSROOT_DIR" -fuse-ld=lld "$@"
EOF
chmod +x "$sdk/cc"
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER="$sdk/cc"
export CC_aarch64_unknown_linux_gnu="$sdk/cc" AR_aarch64_unknown_linux_gnu=llvm-ar
./build.sh --release
./scripts/package.sh
