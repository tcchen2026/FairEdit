#!/usr/bin/env bash
# Cross-build one Windows target and finish its installer before switching targets.
set -euo pipefail
cd "$(dirname "$0")/.."
arch=${1:-x64}
case "$arch" in
    x64)
        export CARGO_BUILD_TARGET=x86_64-pc-windows-gnu
        export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc
        objdump=x86_64-w64-mingw32-objdump
        ;;
    arm64)
        # Tauri also invokes the target windres by name. Scope PATH to this build.
        export PATH="${LLVM_MINGW:?Set LLVM_MINGW to the LLVM-MinGW directory}/bin:$PATH"
        export CARGO_BUILD_TARGET=aarch64-pc-windows-gnullvm
        export CARGO_TARGET_AARCH64_PC_WINDOWS_GNULLVM_LINKER=aarch64-w64-mingw32-clang
        export CARGO_TARGET_AARCH64_PC_WINDOWS_GNULLVM_RUSTFLAGS="-C target-feature=+crt-static"
        objdump=llvm-objdump
        ;;
    *) echo "Usage: $0 [x64|arm64]" >&2; exit 2 ;;
esac
FAIREDIT_VERSION="${FAIREDIT_VERSION:-$(scripts/current-tree-version.sh)}"
export FAIREDIT_VERSION
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/src-tauri/target}"
bin="$CARGO_TARGET_DIR/$CARGO_BUILD_TARGET/setup"
date_version=$(python3 -c 'import os; print(".".join(str(int(n)) for n in os.environ["FAIREDIT_VERSION"][1:11].split(".")))')
export TAURI_CONFIG="{\"version\":\"$date_version\"}"

# Keep removal independent of the WebView2 runtime and the editor process.
unset FAIREDIT_SETUP_DIR
setup=(cargo build --profile setup --locked --manifest-path src-tauri/setup/Cargo.toml)
"${setup[@]}" --bin fairedit-uninstall
./build.sh --release

mkdir -p out/release
cp "$bin/fairedit-uninstall.exe" out/Uninstall.exe
cp LICENSE out/LICENSE.txt
FAIREDIT_SETUP_DIR="$PWD/out" "${setup[@]}" --bin fairedit-setup
cp "$bin/fairedit-setup.exe" out/FairEditSetup.exe

# A mixed installation can link successfully but fail at launch.
python3 - "$arch" <<'PY'
from pathlib import Path
from struct import unpack
import sys

expected = {"x64": 0x8664, "arm64": 0xaa64}[sys.argv[1]]
setup = Path("out/FairEditSetup.exe").read_bytes()
for name in ("fairedit.exe", "faird.exe", "WebView2Loader.dll", "Uninstall.exe", "FairEditSetup.exe"):
    path = Path("out") / name
    with path.open("rb") as file:
        file.seek(60)
        file.seek(unpack("<I", file.read(4))[0])
        if unpack("<4sH", file.read(6)) != (b"PE\0\0", expected):
            raise SystemExit(f"Unexpected Windows architecture in {name}")
    if name != "FairEditSetup.exe" and path.read_bytes() not in setup:
        raise SystemExit(f"Installer does not contain the current {name}")
if Path("out/payload/faird-linux.xz").read_bytes() not in setup:
    raise SystemExit("Installer does not contain the current Linux SSH servers")
PY

# Check static imports too. The process can restrict DLL search paths only
# after Windows has resolved these imports.
for program in out/FairEditSetup.exe out/Uninstall.exe out/fairedit.exe out/faird.exe out/WebView2Loader.dll; do
    imports=$("$objdump" -p "$program" | awk '/DLL Name:/ { print tolower($3) }' | sort -u)
    [[ -n $imports ]]
    for dll in $imports; do
        case "$dll" in
            api-ms-win-*|advapi32.dll|combase.dll|gdi32.dll|kernel32.dll|msvcrt.dll|ntdll.dll|ole32.dll|oleaut32.dll|shell32.dll|user32.dll) continue ;;
            bcryptprimitives.dll|comctl32.dll|dwmapi.dll|imm32.dll|propsys.dll|rpcrt4.dll|shlwapi.dll|userenv.dll|webview2loader.dll|ws2_32.dll)
                if [[ $program == out/fairedit.exe ]]; then continue; fi ;;
        esac
        echo "Unexpected dependency $dll in $program" >&2
        exit 1
    done
done
python3 -B -m zipfile -c "out/release/FairEdit-Windows-$arch.zip" out/FairEditSetup.exe
