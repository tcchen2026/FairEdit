#!/usr/bin/env bash
# Prepare a physical iPad build. Signing and installation stay in Xcode.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" != Darwin ]]; then
    echo "Run this script on the Mac that will sign FairEdit." >&2
    exit 1
fi
for command in xcrun xcodegen pnpm node go python3 cargo rustup; do
    command -v "$command" >/dev/null || { echo "Missing $command. See ipad/README.md." >&2; exit 1; }
done
xcrun --sdk iphoneos --show-sdk-path >/dev/null
target=aarch64-apple-ios
if ! rustup target list --installed | grep -qx "$target"; then
    echo "Run rustup target add $target first." >&2
    exit 1
fi
if [[ -z "${FAIREDIT_VERSION:-}" && -f SOURCE_VERSION && ! -e .git ]]; then
    FAIREDIT_VERSION=$(cat SOURCE_VERSION)
fi
export FAIREDIT_VERSION="${FAIREDIT_VERSION:-$(scripts/current-tree-version.sh)}"
export IPHONEOS_DEPLOYMENT_TARGET=17.0
mkdir -p ipad/generated/Assets.xcassets/AppIcon.appiconset
cp src-tauri/icons/icon-1024.png ipad/generated/Assets.xcassets/AppIcon.appiconset/FairEdit.png
cp ipad/AppIcon.json ipad/generated/Assets.xcassets/AppIcon.appiconset/Contents.json
printf '%s\n' '{"info":{"author":"xcode","version":1}}' > ipad/generated/Assets.xcassets/Contents.json

pnpm install --frozen-lockfile
pnpm exec tsc --project ipad/tsconfig.json --noEmit
pnpm exec vite build frontend --config ipad/vite.config.mjs
node scripts/check-ui.mjs --ipad
python3 -B scripts/payload.py build
export CARGO_TARGET_DIR="$PWD/ipad/core/target"
cargo build --locked --release --target "$target" --manifest-path ipad/core/Cargo.toml
cp "$CARGO_TARGET_DIR/$target/release/libfairedit_ipad.a" ipad/generated/

cd ipad
if [[ ! -f Signing.xcconfig ]]; then
    id=$(uuidgen | tr -d '-' | tr '[:upper:]' '[:lower:]')
    printf 'FAIREDIT_BUNDLE_ID = dev.fairedit.personal.%s\n' "$id" > Signing.xcconfig
    printf '// DEVELOPMENT_TEAM = YOURTEAMID\n' >> Signing.xcconfig
fi
xcodegen generate --spec project.yml
echo "Open ipad/FairEdit.xcodeproj, select a signing team and run on your iPad."
