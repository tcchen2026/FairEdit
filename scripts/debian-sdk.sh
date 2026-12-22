#!/usr/bin/env bash
# Prepare a local development overlay for a Debian system with the GTK and
# WebKit runtimes already installed. No system packages are changed.
set -euo pipefail
cd "$(dirname "$0")/.."
arch=$(dpkg --print-architecture)
triplet=$(dpkg-architecture -qDEB_HOST_MULTIARCH)
sdk="$PWD/tmp/desktop-sdk"
mkdir -p "$sdk"
if [[ $# == 1 ]]; then
    packages=$(realpath "$1")
else
    packages="$PWD/tmp/desktop-debs"
    mkdir -p "$packages"
    webkit=$(dpkg-query -W -f='${Version}' "libwebkit2gtk-4.1-0:$arch")
    (
        cd "$packages"
        apt-get download libgtk-3-dev libatk1.0-dev libatk-bridge2.0-dev libatspi2.0-dev \
            libcloudproviders-dev libsoup-3.0-dev libxtst-dev \
            "libwebkit2gtk-4.1-dev=$webkit" "libjavascriptcoregtk-4.1-dev=$webkit"
    )
fi
for name in libgtk-3-dev libatk1.0-dev libatk-bridge2.0-dev libatspi2.0-dev libcloudproviders-dev \
    libsoup-3.0-dev libxtst-dev libwebkit2gtk-4.1-dev libjavascriptcoregtk-4.1-dev; do
    files=("$packages/$name"_*_"$arch".deb)
    if [[ ! -f "${files[0]}" || "${#files[@]}" -ne 1 ]]; then
        echo "Expected one $name package for $arch in $packages" >&2
        exit 1
    fi
    dpkg-deb --extract "${files[0]}" "$sdk"
done
lib="$sdk/usr/lib/$triplet"
for link in "$lib"/*.so; do
    if [[ -L "$link" && ! -e "$link" ]]; then
        name=$(readlink "$link")
        if [[ "$name" != */* && -e "/usr/lib/$triplet/$name" ]]; then
            ln -s "/usr/lib/$triplet/$name" "$lib/$name"
        fi
    fi
done
PKG_CONFIG_PATH="$lib/pkgconfig" pkg-config --print-errors --exists gtk+-3.0 webkit2gtk-4.1
echo "Prepared $sdk"
