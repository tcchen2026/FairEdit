# Desktop releases

Open **Actions → Release → Run workflow** and choose the source ref. The [manual workflow](../.github/workflows/release.yml) uses the selected commit for every job. Pushing a branch or a tag does not start a release.

| Mode | Result |
| --- | --- |
| `release` (default) | Build and publish all five files as the latest stable GitHub release. |
| `prerelease` | Build and publish all five files in a single GitHub prerelease. |
| `build` | Build the five downloads as workflow artifacts. Leave tags and GitHub Releases untouched. |

The tag uses the UTC commit date and the first six hex digits of the commit ID. For example, `v2026.12.21-abcdef` identifies one source revision. SSH compares only the date.

## Job order

1. **Linux and Windows** share one `ubuntu-24.04` runner. It builds the eight Linux servers first, then the frontend, both Mac backends and the shared license notices. The `desktop-inputs` artifact holds these files for seven days. The runner builds both Linux AppImages and both Windows installers in sequence. MinGW targets Windows x64 and LLVM-MinGW targets Windows ARM64.
2. **macOS** runs on `macos-26-intel` after the Linux job. It verifies the archive digest before extracting the shared inputs. The runner builds the two Rust targets, merges the Intel and Apple Silicon executables with `lipo`, and packages `FairEdit-macOS.dmg`. It needs neither Node nor Go.
3. **Publish** runs only for `prerelease` or `release`. It is the only job granted repository write permission. It checks the source commit, five SHA-256 digests and both ZIP layouts, then uploads the files into a new draft. It publishes only after the draft's commit, file names, sizes and GitHub-reported SHA-256 digests match the build. A pre-existing tag or release stops the job. Inspect an incomplete draft before retrying.

Each desktop verifies the common payload manifest, archive, entry offsets, ELF headers and member digests. Linux extracts the matching native `faird` from that payload. The other desktops ship a native backend alongside the Linux archive.

The workflow caches Cargo downloads and compiled dependencies by runner OS, CPU, Rust version, Cargo manifests and lockfile. The Windows installer's `setup` profile has its own dependency cache. On Linux the target linker is passed through target-only Rust flags so both architectures can reuse the host's build scripts and procedural macros. The Mac job saves the cache after both targets build, before signing, so a packaging or notarization failure leaves the compiled dependencies available for a retry.

The runner refreshes its Ubuntu package indexes on every build. It reuses cached `.deb` files only when their SHA-256 digests match the current APT plan. The two Ubuntu 22.04 sysroots have a separate monthly cache. The workflow also caches Go modules and builds, the pnpm store and Mac packaging wheels. The LLVM-MinGW cache key includes its version and pinned digest. Shared inputs come from the same run. Signing credentials and finished packages stay outside the cache.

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

The [Linux release build](../scripts/linux.sh) targets Ubuntu 22.04 on both x86-64 and ARM64. Clang and LLD use separate sysroots populated from Ubuntu's signed package indexes. The build checks the desktop's ELF version requirements against glibc 2.35 and verifies that `faird` is static. The runner executes the x86-64 AppImage directly and uses QEMU to extract the ARM64 image and check the packaged desktop's version.

For a native development build, run `./scripts/package.sh` after `./build.sh --release`. The packager reads the ELF headers, checks both executables against the payload version and selects the corresponding runtime. A native build can require a newer glibc than the release packages.

Each AppImage starts with a prebuilt [type 2 runtime](https://github.com/AppImage/type2-runtime/releases/tag/20251108) followed by a SquashFS image. The [packager](../scripts/appimage.py) downloads the runtime into a temporary directory on every build. It checks the pinned SHA-256 digest for the target architecture after download and again inside the finished image before making it executable. When updating the pins, compare the release digests and verify both detached signatures against the [upstream signing key](https://github.com/AppImage/type2-runtime/blob/20251108/signing-pubkey.asc). The current signing fingerprint is `570C77ACEA40C0F1B758902CBF96CCA56490F695`.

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

Run `pnpm install --frozen-lockfile` with Node.js 24. Use Rust stable, Go as specified in `faird/go.mod` and Python 3 with LZMA support. The [workflow](../.github/workflows/release.yml) pins the LLVM-MinGW download and its SHA-256 digest.

```sh
# Generate the common archive once per commit.
python3 -B scripts/payload.py build

# Linux with GTK 3, WebKitGTK 4.1 development files and squashfs-tools.
FAIREDIT_PREBUILT=1 ./build.sh --release
./scripts/package.sh

# Both release AppImages on x86-64 Ubuntu with clang, lld, llvm, pkg-config,
# qemu-user, squashfs-tools, desktop-file-utils, ubuntu-keyring and libwebkit2gtk-4.1-0.
rustup target add aarch64-unknown-linux-gnu
FAIREDIT_PREBUILT=1 ./scripts/linux.sh x86_64
FAIREDIT_PREBUILT=1 ./scripts/linux.sh arm64

# Windows x64 from x86-64 Linux with gcc-mingw-w64-x86-64.
rustup target add x86_64-pc-windows-gnu
FAIREDIT_PREBUILT=1 ./scripts/windows.sh x64

# Windows ARM64 from x86-64 Linux with the extracted LLVM-MinGW toolchain.
rustup target add aarch64-pc-windows-gnullvm
LLVM_MINGW=/path/to/llvm-mingw FAIREDIT_PREBUILT=1 ./scripts/windows.sh arm64

# macOS with Xcode and the same out/payload directory.
rustup target add aarch64-apple-darwin x86_64-apple-darwin
FAIREDIT_PREBUILT=1 ./build.sh --release
./scripts/macos.sh
```

Run builds sequentially in a shared checkout so each package finishes before the next target replaces the staging files. The downloads land in `out/release/`. Run `python3 -B tests/release.py` to test draft handling with a simulated GitHub CLI.
