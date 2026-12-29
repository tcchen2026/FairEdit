# FairEdit for iPad

This is the source-installable SSH client for a physical iPad running iPadOS 17 or later. It uses the desktop workbench, Monaco, xterm and the same Linux `faird`. It has one SSH window and no local workspace, local terminal, file transfer or port forwarding. The desktop release jobs do not build or publish the iPad app.

## Install from a Mac

Use Xcode with support for your iPadOS version and the iOS SDK selected by `xcrun`. Install [XcodeGen](https://github.com/yonaskolb/XcodeGen), a current stable Rust toolchain with rustup, Go 1.24.4 or later, Node.js 24, pnpm 11 and Python 3 with LZMA support.

From the repository root, run the following on the Mac.

```sh
brew install xcodegen
rustup target add aarch64-apple-ios
./ipad/prepare.sh
open ipad/FairEdit.xcodeproj
```

The script installs the locked frontend dependencies, prepares the iPad web assets, builds and verifies all eight Linux images, embeds the payload in a Rust static library for the device and generates the Xcode project. It uses the same Git build label for both sides. For a source export without Git metadata, supply the original build label through `FAIREDIT_VERSION` or the included `SOURCE_VERSION` file.

1. Sign in to Xcode with your Apple Account. Under **FairEdit → Signing & Capabilities**, choose your team and leave automatic signing enabled.
2. Connect and unlock the iPad, trust the Mac, and enable Developer Mode when prompted. Select the iPad as the destination, then choose **Product → Run**. The library targets a physical device. A simulator needs a separate Rust target and library.
3. Keep `ipad/Signing.xcconfig`. The first run creates a local bundle ID. To retain the team after regenerating the project, set `DEVELOPMENT_TEAM` in that file. Keep the same bundle ID and team for access to the saved device key. Apple documents a seven-day provisioning limit for a free [Personal Team](https://developer.apple.com/help/account/basics/about-your-developer-account). Run from Xcode again to renew the installation.

Rerun `./ipad/prepare.sh` after changing TypeScript, CSS, Rust, Go, the bundled policy or the project specification. Xcode picks up changes to existing Swift files directly. See [Apple's device instructions](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices).

## Connect and continue work

Enter the server address, SSH port and Linux username. Use a real DNS name or IP address. Enter IPv6 addresses without brackets. Desktop SSH aliases, agent forwarding, jump hosts, keyboard-interactive authentication and SSH certificates are outside this client.

- **Password** keeps the login in native memory for reconnects. Leaving the host releases the connection and its login.
- **iPad key** creates an Ed25519 key in the device keychain. Choose **Copy iPad Public Key** and add that public line to the account's `~/.ssh/authorized_keys` using an existing trusted connection.
- Verify the SHA-256 host fingerprint with the server administrator or console before choosing **Trust and Connect**. A changed key stops the connection. Use **View Saved Host Key** on the native form to inspect the saved fingerprint. Forget it only after verifying a legitimate replacement.
- Keep **Install ~/.fairedit/faird if missing** enabled for first use. Only the matching Linux image is sent. See [remote requirements](../GUIDE.md#connect-over-ssh).

The host page lists **Active Sessions** and the remaining time for detached sessions. Choose a session or open a remote folder or file. From a workspace use the lower-left SSH menu to switch sessions or change hosts. The old session keeps its terminals. Unsaved editor text belongs to its original device, so save before moving between devices.

Backgrounding closes the SSH transport. FairEdit tries the existing ticket on return while the editor is still in memory. If another device took over, only a manual **Reconnect** switches back. **Disconnect & Keep Session** also pauses automatic reconnect. The default retention is eight hours. The other choices are 30 minutes and seven days. If iPadOS terminates the app or its WebKit process, unsaved text can be lost. Log in again and use **Active Sessions** for retained terminals.

## Input

Tap the editor or terminal to type. The docked keyboard adds Esc, Tab, outdent and arrow keys. The terminal offers one-shot Ctrl and shortcuts for Ctrl+C, Ctrl+D and Ctrl+L. The editor offers Undo and Redo. Tap **Done** to dismiss the keyboard. Long-press a file or tab for its context menu.

With a Magic Keyboard, use Cmd+S to save, Cmd+P for file search, Cmd+Shift+P for the command palette, Cmd+J for the bottom terminal and Cmd+Shift+T for a terminal tab. Physical Ctrl combinations go to the focused terminal. Use the trackpad for selection and Cmd-click to open recognized paths inside the workspace.

## First device pass

The iPad target still needs its first Mac build and hardware run. [Monaco does not promise mobile browser support](https://github.com/microsoft/monaco-editor/blob/main/README.md#faq). Check these paths on the iPad.

- Connect with both login methods, dismiss the first trust prompt, retry, and check automatic installation on a clean test account. Confirm the desktop recognizes the same sessions.
- Open a folder, edit and save UTF-8 text, compose Chinese text, move the caret, select, paste and undo. Check the Markdown worker and a large growing log.
- Exercise terminal Return, Backspace, IME, Ctrl+C, application cursor keys and trackpad scrolling. Attach and detach the Magic Keyboard, rotate the device, and resize the window with the bottom terminal visible.
- Leave two dirty tabs, background the app, change one file on the server and resume. Check for disk conflicts without losing text. Switch the session from another device. Verify the original device stays disconnected until manual reconnect.
- Cancel a session switch at the dirty-tab prompt and verify the other device keeps control. Check the countdown after disconnecting with each retention setting.

The standalone input and bridge tests run with `node --test tests/ipad.mjs` from the repository root.
