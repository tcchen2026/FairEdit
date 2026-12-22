# Desktop releases

Open **Actions → Release → Run workflow** and choose the source ref. The [manual workflow](../.github/workflows/release.yml) uses the selected commit for every job. Pushing a branch or a tag does not start a release.

| Mode | Result |
| --- | --- |
| `release` (default) | Build and publish all three files as the latest stable GitHub release. |
| `prerelease` | Build and publish all three files in a single GitHub prerelease. |
| `build` | Build the three downloads as workflow artifacts. Leave tags and GitHub Releases untouched. |

The tag uses the UTC commit date and the first six hex digits of the commit ID. For example, `v2026.12.21-abcdef` identifies one source revision. SSH compares only the date.

## Job order

1. **Linux** runs on `ubuntu-24.04`. It produces `linux-inputs` first. That artifact contains `faird-linux.xz` and `manifest.json`, retained for seven days. The same job consumes the payload to build `FairEdit-Linux-x86_64.AppImage`.
2. **Windows** runs after Linux on `ubuntu-24.04`. MinGW and Rust build the x64 desktop, native setup dialog and uninstaller. Go builds the native `faird.exe`. The only member of `FairEdit-Windows-x64.zip` is `FairEditSetup.exe`.
3. **macOS** runs after Windows on `macos-26-intel`. Xcode supplies the SDK. The Intel runner builds universal binaries for both the desktop and its native backend, each supporting Intel and Apple Silicon. The app carries a single copy of the Linux archive in `Contents/Resources`. The job produces `FairEdit-macOS.dmg`.
4. **Publish** runs only for `prerelease` or `release`. It is the only job granted repository write permission. It checks the source commit, the three SHA-256 digests and the ZIP layout, then uploads all three files into a new draft. It publishes only after the draft's commit, file names and sizes match. A pre-existing tag or release stops the job. Inspect an incomplete draft before retrying.

All desktops use `FAIREDIT_PREBUILT=1`. Windows and macOS download the archive from the same workflow run. Every job checks the manifest against the Linux job's output and verifies the compressed data, entry offsets, ELF headers and member digests. The workflow never launches the cross-built Linux servers.

## macOS credentials

Configure these secrets in the repository's **release** environment. Only the Mac packaging step receives them.

| Secret | Value |
| --- | --- |
| `MACOS_DEVELOPER_ID_P12` | Base64-encoded Developer ID Application certificate and private key in a PKCS#12 file |
| `MACOS_DEVELOPER_ID_PASSWORD` | Password of that file |
| `ASC_KEY_ID` | App Store Connect API key ID |
| `ASC_ISSUER_ID` | Issuer ID of the team API key |
| `ASC_KEY_P8` | Complete text of the private `.p8` key |

A build without the certificate uses an ad hoc signature for testing. When the certificate is present, the build signs and notarizes the disk image. Publishing requires a Developer ID signature and successful notarization. Signing credentials stay in a temporary directory and keychain. They are excluded from build inputs and artifacts.

The standalone macOS build uses the hardened runtime for Developer ID signing. It does not request the App Sandbox entitlement. Local terminals run development tools with the user's normal permissions. SSH terminals remain on the remote host.

The DMG places the app beside a link to Applications. The release job installs pinned, hash-checked wheels before signing, then verifies the mounted image, signed bundle and embedded payload. Run `node scripts/macos-art.mjs` with Chromium to regenerate the artwork after changing the layout or icon. The preview in `tmp/review/dmg-layout.png` approximates Finder's live icons.

## Linux AppImage

Run `./scripts/package.sh` after a Linux release build. It checks that the desktop and native backend have matching versions, builds the AppImage, launches its version command without FUSE and writes a SHA-256 file beside the image. The release workflow uploads the AppImage alone.

The AppImage uses the host's GTK 3 and WebKitGTK 4.1 libraries. On a machine without FUSE, run `./FairEdit-Linux-x86_64.AppImage --appimage-extract-and-run` and append any file, folder or SSH arguments.

## Windows installation

Extract the ZIP and run `FairEditSetup.exe`. Setup installs the desktop, local service, WebView2 loader, notices and a standalone uninstaller in `%LOCALAPPDATA%\FairEdit` for the current user. The desktop needs the Microsoft Edge WebView2 Runtime. Setup runs without administrator privileges and creates a Start menu shortcut.

The desktop shortcut and **Open with FairEdit** on folders and folder backgrounds are enabled initially. A separate checkbox adds the same command to every file. **File types** chooses which extensions offer FairEdit in **Open with** and Windows default app settings. The list comes from `bundle.fileAssociations` in `src-tauri/tauri.conf.json`, shared with Finder. Setup never changes the default handler. It can open the Windows settings page on request.

Close FairEdit before updating. Setup uses **Reinstall** for an existing build from the same UTC day and **Update** for another day. It stages files on the destination volume and attempts rollback if a rename fails. Use Windows **Installed apps** to uninstall. User settings and workspace files are preserved.

Run `FairEditSetup.exe /S` or `Uninstall.exe /S` for unattended operation. Setup keeps the previous options on a reinstall or update. Silent mode opens neither FairEdit nor Windows Settings. On Linux, `python3 -B tests/windows_setup.py` exercises the ZIP in an isolated Wine profile with Xvfb and xdotool. Pass `--screenshots tmp/review` to save the dialog images with ImageMagick.

## Linux server payload

| Payload entry | Intended userspace |
| --- | --- |
| `amd64` | x86-64 |
| `x86` | 32-bit x86 with software floating point |
| `arm64` | 64-bit ARM |
| `arm6` | Little-endian ARMv6 or newer with a 32-bit userspace, including the original Raspberry Pi Zero |
| `mips` | Big-endian MIPS32 O32 with software floating point |
| `mipsle` | Little-endian MIPS32 O32 with software floating point |
| `mips64le` | Little-endian MIPS64 with a 64-bit userspace, including Loongson 2 |
| `loong64` | LoongArch64 |

The SSH handshake rejects a Windows marker before opening a shell. Other valid identifications proceed to `uname`. Linux selection also reads the ELF class and byte order of `/bin/sh`. A 64-bit kernel can run a 32-bit userspace. MIPS N32 is unsupported. Kernel, memory, tool availability and permissions still determine whether a given host can run the service.

## Build from a checkout

Run `pnpm install --frozen-lockfile` with Node.js 24. Use Rust stable, Go as specified in `faird/go.mod` and Python 3 with LZMA support. The [tool setup](../.github/actions/desktop/action.yml) lists the versions used in Actions.

```sh
# Generate the common archive once per commit.
python3 -B scripts/payload.py build

# Linux with GTK 3, WebKitGTK 4.1 development files and squashfs-tools.
FAIREDIT_PREBUILT=1 ./build.sh --release
./scripts/package.sh

# Windows from x86-64 Linux with gcc-mingw-w64-x86-64.
rustup target add x86_64-pc-windows-gnu
FAIREDIT_PREBUILT=1 ./scripts/windows.sh

# macOS with Xcode and the same out/payload directory.
rustup target add aarch64-apple-darwin x86_64-apple-darwin
FAIREDIT_PREBUILT=1 ./build.sh --release
./scripts/macos.sh
```

Use separate checkouts or build directories for platform-specific outputs. The downloads land in `out/release/`. Run `python3 -B tests/release.py` to test draft handling with a simulated GitHub CLI.
