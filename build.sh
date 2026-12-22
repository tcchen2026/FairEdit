#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p out

python=python3
ext=
case "$OSTYPE" in
    linux*) os=linux ;;
    darwin*) os=darwin ;;
    msys*|cygwin*) os=windows; ext=.exe; python=python ;;
    *) echo "Unsupported desktop OS." >&2; exit 1 ;;
esac

windows_arch=
linux_arch=
case "${CARGO_BUILD_TARGET:-}" in
    x86_64-unknown-linux-gnu) linux_arch=amd64 ;;
    aarch64-unknown-linux-gnu) linux_arch=arm64 ;;
    x86_64-pc-windows-gnu) windows_arch=amd64 ;;
    aarch64-pc-windows-gnullvm) windows_arch=arm64 ;;
esac
if [[ -n $windows_arch ]]; then
    os=windows
    ext=.exe
fi

# Pin the desktop and every server in the shared payload to the same source.
export FAIREDIT_VERSION="${FAIREDIT_VERSION:-$(scripts/current-tree-version.sh)}"
if [[ ! $FAIREDIT_VERSION =~ ^v[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9a-f]{6}$ ]]; then
    echo "Expected FAIREDIT_VERSION=vYYYY.MM.DD-abcdef." >&2
    exit 1
fi
printf 'Building FairEdit %s for %s\n' "$FAIREDIT_VERSION" "$os"
export FAIREDIT_PAYLOAD_DIR="$PWD/out/payload"
shared=${FAIREDIT_SHARED_DIR:-}
if [[ -n $shared || ${FAIREDIT_PREBUILT:-0} == 1 ]]; then
    if [[ ${GITHUB_ACTIONS:-} == true && ! ${FAIREDIT_MANIFEST_SHA256:-} =~ ^[a-f0-9]{64}$ ]]; then
        echo "Missing faird manifest digest." >&2
        exit 1
    fi
    verify=(verify)
    if [[ -n $shared && $os == linux ]]; then
        verify+=(--native out/faird.tmp)
        if [[ -n $linux_arch ]]; then verify+=(--arch "$linux_arch"); fi
    fi
    "$python" -B scripts/payload.py "${verify[@]}"
else
    "$python" -B scripts/payload.py build
fi

if [[ $os == linux ]] && ! pkg-config --exists gtk+-3.0 webkit2gtk-4.1; then
    sdk=("$PWD"/tmp/desktop-sdk/usr/lib/*/pkgconfig)
    if [[ ! -d "${sdk[0]}" ]]; then
        echo "Install the GTK 3 and WebKitGTK 4.1 development packages or run scripts/debian-sdk.sh." >&2
        exit 1
    fi
    export PKG_CONFIG_PATH="${sdk[0]}${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
    export LIBRARY_PATH="${sdk[0]%/pkgconfig}${LIBRARY_PATH:+:$LIBRARY_PATH}"
fi
target="$PWD/src-tauri/target"
if [[ $os == linux && -d tmp/cargo-target ]]; then
    target=$(realpath tmp/cargo-target)
fi
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$target}"
if [[ $python == python ]]; then
    # Native Windows tools need drive letters even when launched by Git Bash.
    FAIREDIT_PAYLOAD_DIR=$(cygpath -am "$FAIREDIT_PAYLOAD_DIR")
    CARGO_TARGET_DIR=$(cygpath -am "$CARGO_TARGET_DIR")
fi
mode=debug
cargo_flags=(--manifest-path src-tauri/Cargo.toml --locked)
stamp="-X main.buildVersion=$FAIREDIT_VERSION"
go_flags="$stamp"
if [[ ${1:-} == --release ]]; then
    mode=release
    cargo_flags+=(--release)
    go_flags="-s -w $stamp"
fi

build_native_server() (
    cd faird
    export CGO_ENABLED=0 GOOS="$os" GOARCH="$1"
    go build -mod=readonly -buildvcs=false -trimpath -ldflags="$go_flags" -o "../out/$2" .
)

if [[ -z $shared ]]; then
    pnpm run build:ui
elif [[ ! -s dist/index.html || ! -s $shared/notices.json ]]; then
    echo "Missing shared desktop inputs." >&2
    exit 1
fi
if [[ $os == darwin ]]; then
    export MACOSX_DEPLOYMENT_TARGET=13.0
    if [[ -z $shared ]]; then
        build_native_server amd64 faird-amd64
        build_native_server arm64 faird-arm64
    fi
    lipo -create "${shared:-out}/faird-amd64" "${shared:-out}/faird-arm64" -output out/faird.tmp
    cargo build "${cargo_flags[@]}" --target aarch64-apple-darwin --target x86_64-apple-darwin
    lipo -create "$CARGO_TARGET_DIR/aarch64-apple-darwin/$mode/fairedit" \
        "$CARGO_TARGET_DIR/x86_64-apple-darwin/$mode/fairedit" -output out/fairedit.tmp
elif [[ -n $windows_arch ]]; then
    build_native_server "$windows_arch" faird.exe.tmp
    cargo build "${cargo_flags[@]}" --target "$CARGO_BUILD_TARGET"
    bin="$CARGO_TARGET_DIR/$CARGO_BUILD_TARGET/$mode"
    cp "$bin/fairedit.exe" out/fairedit.exe.tmp
    cp "$bin/WebView2Loader.dll" out/WebView2Loader.dll
else
    if [[ -z $shared || $os != linux ]]; then
        build_native_server "${linux_arch:-$(go env GOARCH)}" "faird$ext.tmp"
    fi
    cargo build "${cargo_flags[@]}"
    cp "$CARGO_TARGET_DIR/${CARGO_BUILD_TARGET:+$CARGO_BUILD_TARGET/}$mode/fairedit$ext" "out/fairedit$ext.tmp"
fi

"$python" -B scripts/notices.py
mv "out/faird$ext.tmp" "out/faird$ext"
mv "out/fairedit$ext.tmp" "out/fairedit$ext"
