#!/usr/bin/env bash
# Cross-build the x64 desktop and package a single per-user installer.
set -euo pipefail
cd "$(dirname "$0")/.."
FAIREDIT_VERSION="${FAIREDIT_VERSION:-$(scripts/current-tree-version.sh)}"
export FAIREDIT_VERSION CARGO_BUILD_TARGET=x86_64-pc-windows-gnu
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc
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

# Check static imports too. The process can restrict DLL search paths only
# after Windows has resolved these imports.
for program in out/FairEditSetup.exe out/Uninstall.exe; do
    imports=$(x86_64-w64-mingw32-objdump -p "$program" | awk '/DLL Name:/ { print tolower($3) }' | sort -u)
    [[ -n $imports ]]
    for dll in $imports; do
        case "$dll" in
            api-ms-win-*|advapi32.dll|combase.dll|gdi32.dll|kernel32.dll|msvcrt.dll|ntdll.dll|ole32.dll|oleaut32.dll|shell32.dll|user32.dll) ;;
            *) echo "Unexpected setup dependency $dll in $program" >&2; exit 1 ;;
        esac
    done
done
python3 -B -m zipfile -c out/release/FairEdit-Windows-x64.zip out/FairEditSetup.exe
