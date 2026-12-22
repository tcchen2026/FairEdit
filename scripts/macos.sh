#!/usr/bin/env bash
# Use ad hoc signing for builds without a Developer ID. A requested signed
# build must complete signing, notarization and stapling before publication.
set -euo pipefail
cd "$(dirname "$0")/.."
tools="${FAIREDIT_DMG_TOOLS:-$PWD/tmp/dmg-tools}"
if [[ ${1:-} == --prepare ]]; then
    python3 -m venv "$tools"
    "$tools/bin/python" -m pip install --disable-pip-version-check --require-hashes \
        --only-binary=:all: --no-deps -r packaging/macos/dmg-requirements.txt
    exit 0
fi
if [[ ! -x "$tools/bin/dmgbuild" ]]; then
    (
        unset MACOS_DEVELOPER_ID_P12 MACOS_DEVELOPER_ID_PASSWORD ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_P8
        "$0" --prepare
    )
fi
mkdir -p out/release
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/fairedit-macos.XXXXXXXX")
keychain="$work/signing.keychain-db"
volume="$work/volume"
mounted=false
cleanup() {
    rm -f "$work/cert.p12" "$work/notary.p8"
    if [[ -f $keychain ]]; then
        security delete-keychain "$keychain" || true
    fi
    if [[ $mounted == true ]]; then
        hdiutil detach "$volume" || hdiutil detach -force "$volume" || return
    fi
    rm -rf "$work"
}
trap cleanup EXIT

app="$work/FairEdit.app"
dmg="$work/FairEdit-macOS.dmg"
export -n MACOS_DEVELOPER_ID_P12 MACOS_DEVELOPER_ID_PASSWORD ASC_KEY_P8
python3 -B packaging/macos/bundle.py out "$app"
plutil -lint "$app/Contents/Info.plist"
for program in fairedit faird; do
    lipo "$app/Contents/MacOS/$program" -verify_arch arm64 x86_64
done
identity=-
sign=(--force)
if [[ ${FAIREDIT_SIGN:-false} == true ]]; then
    : "${MACOS_DEVELOPER_ID_P12:?Missing Developer ID certificate}"
    : "${MACOS_DEVELOPER_ID_PASSWORD:?Missing Developer ID certificate password}"
    : "${ASC_KEY_ID:?Missing App Store Connect key ID}"
    : "${ASC_ISSUER_ID:?Missing App Store Connect issuer}"
    : "${ASC_KEY_P8:?Missing App Store Connect private key}"

    umask 077
    pass=$(openssl rand -hex 32)
    previous=$(security list-keychains -d user)
    security create-keychain -p "$pass" "$keychain"
    security set-keychain-settings -lut 7200 "$keychain"
    security unlock-keychain -p "$pass" "$keychain"
    printf '%s' "$MACOS_DEVELOPER_ID_P12" | base64 --decode > "$work/cert.p12"
    security import "$work/cert.p12" -k "$keychain" -P "$MACOS_DEVELOPER_ID_PASSWORD" -T /usr/bin/codesign
    unset MACOS_DEVELOPER_ID_P12 MACOS_DEVELOPER_ID_PASSWORD
    rm -f "$work/cert.p12"
    security set-key-partition-list -S apple-tool:,apple: -s -k "$pass" "$keychain" >/dev/null
    identity=$(security find-identity -v -p codesigning "$keychain" | awk '/"Developer ID Application: / {print $2}')
    if [[ ! $identity =~ ^[[:xdigit:]]{40}$ ]]; then
        echo "Expected one valid Developer ID Application identity in the P12." >&2
        exit 1
    fi
    # Let codesign resolve the certificate chain through the user search list.
    # Deleting the temporary keychain on exit removes its entry.
    search=("$keychain")
    while IFS='"' read -r _ path _; do
        if [[ -n $path ]]; then search+=("$path"); fi
    done <<< "$previous"
    security list-keychains -d user -s "${search[@]}"
    if ! security find-identity -v -p codesigning | grep -F " $identity " >/dev/null; then
        echo "The imported Developer ID is missing from the user keychain search list." >&2
        exit 1
    fi
    printf '%s\n' "$ASC_KEY_P8" > "$work/notary.p8"
    unset ASC_KEY_P8 pass
    umask 022
    sign+=(--options runtime --timestamp)
fi
codesign "${sign[@]}" --sign "$identity" "$app/Contents/MacOS/faird"
codesign "${sign[@]}" --sign "$identity" "$app"
codesign --verify --deep --strict "$app"

for attempt in 1 2 3; do
    if "$tools/bin/dmgbuild" -s packaging/macos/dmg-settings.py -D "app=$app" FairEdit "$dmg"; then
        break
    fi
    if [[ $attempt == 3 ]]; then exit 1; fi
    rm -f "$dmg"
    sleep 3
done
mkdir "$volume"
hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$volume" "$dmg" >/dev/null
mounted=true
[[ $(readlink "$volume/Applications") == /Applications ]]
[[ -s "$volume/.DS_Store" && -s "$volume/.background.tiff" ]]
if ! codesign --verify --deep --strict --verbose=2 "$volume/FairEdit.app"; then
    # Show attribute names without dumping their contents into the build log.
    /usr/bin/xattr -r "$volume/FairEdit.app" >&2 || true
    exit 1
fi
cmp out/payload/faird-linux.xz "$volume/FairEdit.app/Contents/Resources/faird-linux.xz"
hdiutil detach "$volume"
mounted=false
if [[ $identity != - ]]; then
    identifier=$(plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist")
    codesign --force --timestamp --identifier "$identifier.dmg" --sign "$identity" "$dmg"
    codesign --verify --strict "$dmg"
    auth=(--key "$work/notary.p8" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID")
    if ! xcrun notarytool submit "$dmg" "${auth[@]}" --wait --timeout 45m --output-format json > "$work/notary.json" ||
        [[ $(plutil -extract status raw -o - "$work/notary.json") != Accepted ]]; then
        if id=$(plutil -extract id raw -o - "$work/notary.json" 2>/dev/null); then
            xcrun notarytool log "$id" "${auth[@]}" >&2 || true
        fi
        echo "Apple did not accept the disk image." >&2
        exit 1
    fi
    xcrun stapler staple "$dmg"
    xcrun stapler validate "$dmg"
    spctl --assess --type open --context context:primary-signature "$dmg"
fi
hdiutil verify "$dmg"
mv "$dmg" out/release/FairEdit-macOS.dmg
