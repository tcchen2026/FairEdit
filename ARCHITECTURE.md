# FairEdit architecture

The Windows, macOS and Linux desktops open a file or directory locally or over SSH. The remote workspace host runs Linux. The current build supports browsing, recent files and folders, workspace file operations, single-file transfers, search, Git status and history, Monaco editing, read-only large and binary views, passive Markdown and raster previews, forwarded TCP ports, and an integrated terminal. The workspace daemon can retain a remote shell through transport loss. It has no plugin system.

The [user guide](GUIDE.md) and [measurements](docs/measurements.md) describe the tested build. The design sections also cover longer-term goals such as durable save recovery, region editing, scheduling and a host-side terminal screen model. These remain future work.

Four decisions shape the design.

1. Run the same workspace program wherever the files live.
2. Bind each window to one authority. A local window can replace its workspace through the native picker. An SSH window stays bound to its selected endpoint.
3. Make the cost of showing a screen depend on the requested data. A slow filesystem, large repository, or stalled connection must leave the user free to cancel, switch documents, and close the window.
4. Give the workspace a lifetime independent of its SSH connection. A detached remote workspace survives for eight hours by default.

## Start with a file or directory

The local launcher offers **Open File**, **Open Folder**, recent entries and the **Local** status button. The SSH dialog collects a host and an optional path. With no path, the bridge acknowledges the connection and reports the remote home path before the user chooses a grant. Crossing the local/remote boundary focuses a matching window or creates a separate WebView with a fresh grant. It replaces an empty launcher and leaves an open local workspace intact. A single-file grant opens just that file. It does not authorize a scan of its parent or Git repository.

```text
                       Trusted launcher
                    User selects a target
                    /                    \
      Local workspace window           SSH workspace window
      Tauri Core + WebView             Tauri Core + WebView
                |                               |
           private pipes                ssh -T (stdio)
                |                               |
                |                      faird --bridge
                |                               | Unix socket
         faird --stdio                   faird --daemon
         on this machine                 on the chosen host
                |                               |
        local files and PTYs            remote files and PTYs
```

Use **Tauri 2, TypeScript with native DOM APIs, Monaco and one workspace executable, `faird`**. Each operating system account runs one FairEdit desktop process with independent windows. Local and remote sessions run the same backend source built for the appropriate target. Both use the same protocol, including cancellation and error handling. Running the local backend as a child process also keeps filesystem stalls out of the desktop event loop.

| Component | Responsibility |
| --- | --- |
| WebView | Virtualized lists, editor views, input, pending edits and visible operation state |
| Tauri Core | Bind the window to one connection, enforce limits, validate messages and manage lifetime |
| Shared protocol specification | Versioned message types, bounded decoding, request IDs, errors and compatibility fixtures |
| `faird` | Workspace lifetime, terminal PTYs, file access, document versions, search, Git status and history |
| Worker processes | Isolate Git metadata reads and image decoding with separate deadlines and memory budgets |

### iPad SSH client

The [source-installed iPad client](ipad/README.md) uses UIKit and a single nonpersistent WKWebView. It shares the desktop TypeScript workbench, Monaco, xterm and the Linux daemon. Its [Vite configuration](ipad/vite.config.mjs) replaces the desktop IPC import with a [small adapter](ipad/bridge.ts). The native view follows the safe area and docked keyboard. Touch row heights feed the virtual lists directly. Command shortcuts go to the workbench, while Control combinations stay with the focused terminal.

The [native login form](ipad/App/LoginViewController.swift) chooses an immutable address, port, account, authentication method and installation permission before creating the WebView. Recent hosts come only from that form. The [SSH transport](ipad/core/src/ssh.rs) uses russh with password or device key authentication. The iPad keychain stores the Ed25519 signing seed and the explicitly approved host fingerprint for each address and port. A different key stops login. Passwords and reconnect tickets remain in native memory. Changing hosts closes this WebView and returns to the native form. There is no local workspace, PTY, file transfer, port forwarding or general-purpose SSH command API in this client.

The [resource handler](ipad/App/BundleScheme.swift) maps exact URLs to signed assets. The browser loads only the packaged entry page after installing the shared [WebKit rules](src-tauri/src/web-rules.json) and [initialization script](src-tauri/src/browser.js). The page has no network connections. The [bridge](ipad/App/SSHBridge.swift) accepts messages only from this page's main frame. Swift limits queued requests to 64 and 24 MiB of request text. It bounds unconsumed workspace events at 256 messages and 8 MiB. A queue overflow closes the SSH stream. A scene identifier keeps late callbacks out of the next account.

The [Rust static library](ipad/core/src/lib.rs) shares the desktop [installation policy](src-tauri/src/service.rs), payload checks, RPC framing, reply validation, settings validation and [session handshake](src-tauri/src/remote.rs). The iPad build embeds the same eight Linux targets. On a new connection, fixed probe, optional installer and bridge commands use distinct channels of an authenticated transport. Only the selected image travels to the host. Manual updates use an independent transport. Backgrounding closes connections without ending the retained daemon. Foreground recovery uses the existing ticket and never initiates a switch.

The [single-window controller](ipad/core/src/workspace.rs) prepares an ordinary workspace before prompting about dirty editors. When selecting an existing session it defers the switch itself until the prompt succeeds. Cancelling leaves both devices in place. A successful change detaches the old session. Editor models and recent paths stay in memory for the current account. A temporarily disconnected scene may resume those models in the same process. A terminated process cannot restore unsaved text from the server.

### Process and window lifetime

The [launcher](src-tauri/src/instance.rs) resolves relative local paths before forwarding an open request. A later launch sends one bounded request, waits for acknowledgement and exits. On Linux and macOS an advisory lock protects a Unix socket in a private directory. Both ends check the peer UID. On Windows a local named pipe uses the account SID in its name and access rules. The client checks the server owner before forwarding. Version and platform queries exit independently. The operating system may run its own WebView helpers.

The [window registry](src-tauri/src/windows.rs) assigns up to 32 live windows distinct, non-reused labels. It installs state before the WebView loads. Every workspace command obtains its state from the invoking WebView. A session number also has to match the active backend in that window. Only the native launcher, picker or a verified history entry can grant a local path. An empty local window is always available. An SSH window can also open another host page using only its native endpoint. The new window inherits no workspace grant, installer permission or connection. A window cannot name another window as the target of a title, close or other control request.

Ordinary folder opens converge on one window per canonical root within the local or exact SSH alias scope. Single-file grants leave the parent unclaimed. The registry keeps ownership through disconnection and releases it on replacement or destruction. A known root can be focused before starting a WebView or backend. After `faird` resolves a path, native code checks and publishes ownership under one lock. An explicit **Active Sessions** choice matches the remote session ID within that endpoint. Separate sessions created on other devices can share a folder. If that session already has a window here, the desktop focuses it and sends the user’s choice to that window’s private channel. A local connection generation prevents a delayed choice from reconnecting a replacement workspace. An empty launcher closes after a successful redirect.

Each window owns its connection, picker, transfer slot, editor models and close confirmation. Destroying one window retires its label immediately and releases its resources outside the window destruction callback. On macOS, Finder and the Dock use the same native window creation path. The Dock reads a bounded in-memory snapshot of recent folders and checks the selected entry again before opening it. AppKit Quit requests pass through each window’s normal close checks. Cancelling in any window keeps the application running.

### Workspace selection and history

The [SSH host page](frontend/src/Connection.ts) sends a `browse` request with `homeOnly` and waits for a validated reply before showing **Connected**. [The bridge](faird/picker_linux.go) reports the home path without reading the directory or starting a workspace daemon. The [SSH picker](frontend/src/RemotePicker.ts) borrows this connection. Cancelling the picker returns to the connected host page. Choosing a recent file or folder can attach directly over the same stream.

When a workspace is already active, the picker owns a disposable connection to the same host. The bridge accepts bounded `browse` and `sessions` requests until `attach` takes over the stream. A picker keeps one directory cursor. Each response returns at most 256 names, examines up to 1,024 candidates and can retain one lookahead entry. The cursor expires after two minutes. Results are sorted within a page. The client retains three pages, debounces prefix queries for 180 ms and drops obsolete replies. It can skip directly to a typed path.

Closing a disposable picker stops its handshake, platform probe or browser process. An authorized installer that has started can finish publishing the binary and management stamp. Each picker has its own ID and cancellation state. A late close cannot revoke the next selection. An in-workspace file opens as a tab on the existing session. A new workspace starts its own terminal on demand.

Each window can prepare one replacement while its original workspace and SSH ticket stay active. The desktop resolves duplicates before asking the UI to check unsaved edits, running terminals and active operations. The UI answers with the pending generation and its decision. Acceptance checks ownership again in case another window opened the folder during confirmation. Cancellation, failure and redirection discard the candidate. Only a successful replacement retires the previous connection.

[Native history](src-tauri/src/recent.rs) stores paths and a separate list of up to 16 distinct SSH destinations in one local application data file. A successful host connection can record an alias without creating a folder grant. Only the local launcher receives the machine list. Up to 16 folders and 16 files are retained for local use, with the same limits shared across SSH hosts. Each entry records a host alias or local scope, root, optional relative file and whether the original grant covered a single file. The desktop supplies the host from the connection. Remote history reads and removal requests are scoped to that alias. A local recent selection must match a stored entry. The resulting root and grant must match the selection.

History writes use a per-process mutex, a short retry budget for the cross-process lock and a temporary file published by rename. The history file is limited to 1 MiB. Opening a workspace can succeed even if history cannot be written. Successful moves remap paths under the affected subtree. Successful deletion forgets them. Reopening a recent file never restores a reconnect ticket.

### Editor lifetime and browsing tabs

The [tab manager](frontend/src/Tabs.ts) loads Monaco on the first document that needs an editor. Explorer, search, the large-file reader and the hex viewer can all run before that import. One editor switches between document models. Each document retains its cursor, scroll position and any temporary word wrap override. With no explicit setting, Markdown wraps and other languages keep their original line layout.

The [Monaco 0.55.1 patch](patches/monaco-editor@0.55.1.patch) orders the offsets used by the editor's input textarea while preserving the model's selection direction. Reversed offsets can collapse the browser selection and drop the first character typed over it. Check the reverse-selection tests before removing this patch on upgrade.

FairEdit chooses which tab to reuse after the new file opens successfully. An edit made while the request was in flight protects that tab. The least recently viewed of three browsing tabs gives up its slot first. Reuse leaves the other tabs in place. Kept files, unsaved edits and files already saved in the tab stay open. The window caps file tabs at 32. Terminals and the shared diff tab have separate lifetimes.

When an SSH connection resumes or a fresh session takes over the retained tabs, the tab manager queues unsaved documents in order of most recent use, followed by the visible file. At most two version checks run together. They use the existing `stat` operation, including the digest for editor files. Checks wait for an in-flight save on the same document. Session changes retire the queue. A result applies only to the same open document, path and base revision. A changed version and a failed check have separate tab warnings. Neither changes the model, its undo history or the active tab.

### Settings by account and folder

[The desktop](src-tauri/src/settings.rs) reads the local User file from the platform configuration directory. An SSH window can inherit validated preferences from that file. It receives neither the local path nor a write version. Native code refuses User writes from remote windows even when the WebView sends a direct request.

[The shared backend](faird/settings.go) selects the Remote and Workspace files. For a local folder, `os.UserConfigDir` supplies the parent of `fairedit`. For SSH, the authenticated user's home supplies the parent of `.fairedit`. Only an SSH connection can use the Remote scope. Workspace settings require a folder grant. A single-file grant never adopts settings from its parent. Aliases that reach the same remote account and folder share the same settings. No project file, SSH alias or client-provided path chooses the settings directory.

The workspace directory key has a readable prefix followed by an underscore and the first eight lowercase hexadecimal digits of SHA-256 over the original canonical absolute path in UTF-8. The prefix folds ASCII uppercase to lowercase, collapses runs outside `a-z0-9` into an underscore and trims leading and trailing underscores. Keep at most the final 96 characters and drop any leading underscore. Use `workspace` for an empty prefix. This transformation is lossy. The full `_workspace` value in the file must match the actual folder before any read or replacement. A mismatch disables the scope without overwriting the other file.

Settings load asynchronously with the active session generation. The desktop applies a fixed allowlist of typed scalar preferences. Each layer has a 16 KiB file budget. Changes carry the last observed file revision. Save checks for stale edits and uses a sibling temporary file. A failed read or conflicting save leaves other scopes usable. The search worker enforces its own 32 MiB ceiling regardless of the requested limit.

## One Go backend, no cgo

Build `faird` in **Go with `CGO_ENABLED=0`** for both local and remote workspaces. The desktop uses Rust for Tauri Core. Every desktop ships a native backend for local workspaces, Git status and image decoding. Linux builds also provide the SSH bridge and detached daemon. Relative protocol paths use forward slashes across all three desktops. Windows uses the system [ReplaceFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew) with metadata merging for saves. Unix uses directory-relative replacement. Users need no Go toolchain. Keep protocol definitions and compatibility fixtures common across Rust and Go.

Cross-building for small Linux machines drives this choice. [Go](https://go.dev/doc/install/source) supports `linux/mips` and `linux/mipsle` with `GOMIPS=softfloat` or `hardfloat`. [Rust's Linux MIPS32 targets](https://doc.rust-lang.org/rustc/platform-support.html#tier-3) are Tier 3 with no official builds or routine testing. Supporting them would cost additional toolchain maintenance. Compatibility with particular kernels, PTYs and memory budgets still needs evaluation.

Keep the protocol independent of native word size and byte order. Use 64-bit file positions even on 32-bit machines. Check sizes before converting to a platform integer. Lower worker counts, cache limits and terminal history on small hosts. Keep the default executable independent of any host Git library.

### Linux binary compatibility

Ship a standalone Linux `faird` with no required dynamic loader or shared libraries. [A newer glibc symbol](https://developers.redhat.com/articles/2021/12/17/why-glibc-234-removed-libpthread) can prevent startup on an older host. A missing [ELF interpreter](https://man7.org/linux/man-pages/man2/execve.2.html) can produce a file-not-found error even when the executable exists. These failures precede argument parsing, so every mode of the same binary is affected.

Keep `CGO_ENABLED=0` and check each final Linux artifact with [`readelf --program-headers --dynamic --version-info`](https://sourceware.org/binutils/docs/binutils/readelf.html). Expect no `PT_INTERP` segment, `DT_NEEDED` dependencies or `GLIBC_*` version requirements. Check CPU and kernel compatibility separately. This target applies to the backend. The desktop WebView and the host's shell have their own runtime dependencies.

Keep `libgit2` and `purego` out of the executable. The [Linux loader in purego](https://github.com/ebitengine/purego/blob/v0.11.3/dlfcn_nocgo_linux.go) imports `libdl.so.2` even with cgo disabled, and its [no-cgo platforms](https://github.com/ebitengine/purego#supported-platforms) omit MIPS32.

## Per-user installation

Ship the native backend next to the desktop executable. A single solid XZ stream holds the [eight Linux executables](docs/release.md#linux-server-payload). The build pins the index and checksums in the desktop. The client verifies the stream, decodes through the selected entry, checks its digest and sends only that executable over SSH in gzip format. The [installer](src-tauri/src/install.sh) writes **`~/.fairedit/faird`** in the authenticated user's home. The local child owns its workspace directly. The remote daemon can accept a new connection to an existing workspace.

1. At SSH login, check the OS, architecture and installed version. Select only a known, bundled artifact. On MIPS, establish the userspace ABI and byte order before choosing an image. A generic machine name alone is insufficient. Stop on an unsupported or ambiguous target.
2. Parse the output of `faird --version` as a release day and a six-hex commit label. [The build script](scripts/current-tree-version.sh) uses the UTC Git committer date. Only the day participates in ordering. A missing server requires installation permission. An earlier managed day triggers an automatic upgrade. Same-day and later servers are reused even when their digests and labels differ. A new connection prompts for a client upgrade only when the server's release day is later. The desktop selects only its own bundled artifact. The peer cannot supply an arbitrary client path, download URL or executable to run locally.
3. Require a private, user-owned directory. Reject symlinks and unsafe ownership. Verify a temporary file in that directory against the local digest and build label. Recheck the installed SHA-256 against the probe and the managed installation stamp while holding the installation lock. Publish the executable atomically at mode `0700`. No root access, system-wide service or SSH configuration change is required for installation.
4. A running daemon keeps its original code and reports its own version on attachment. A reconnect skips the installer. New sessions use the current executable. The prerelease supports one protocol and rejects incompatible peers. Sockets live in a private runtime directory independent of the executable.

## Keep remote data away from local authority

Assume a hostile host can replace its copy of `faird`, invent any reply, stall, or misreport a successful save. The desktop must enforce its own policy even if the peer ignores every rule. Viewing remote data inevitably consumes local memory, CPU and bandwidth. The goal is to bound those costs and deny the peer authority over local files, credentials, processes and settings.

- **Separate grants.** A remote window has a private WebView, a fixed SSH target and no local workspace or terminal grant. Its only local transition opens a blank window without path or command arguments. Explicit transfers require a native file dialog. Sharing a local port with the host requires a native question. Native code refuses other SSH targets, window labels and local paths from a remote window. Its [Tauri capabilities](https://v2.tauri.app/security/capabilities/) omit general filesystem, shell, event and window-control APIs. Windows share the Rust process, so a crash or compromise of that process can affect every window.
- **Bind requests to the caller.** The desktop chooses the connection from the calling window. The peer can only reply to outstanding requests, including explicit subscriptions. A returned path, URI, request ID or file handle cannot select a different endpoint. Disconnect revokes all connection handles. A reattached workspace issues fresh handles after authorization. A failed remote operation never falls back to a local path.
- **Treat content as data.** Render filenames, search snippets, diagnostics and Git output as text. Make control characters visible in labels. Disable automatic links, active web content, project scripts and repository-supplied settings. Ship Monaco, the terminal component, language definitions and workers with the application. Omit the extension host, marketplace and dynamic plugin loader.
- **Constrain SSH.** Verify host keys, block unexpected changes, and disable agent and X11 forwarding. Clear every port forward from workspace connections. Only a [port that the user opens](#forwarded-ports) gets a connection that keeps one. Avoid shared control connections and peer-selected proxy commands. See [OpenSSH client configuration](https://man.openbsd.org/ssh_config).
- **Enforce grants at open and save.** Bind handles to the session, authorized root and access mode. Keep raw names separate from display labels. Resolve paths relative to open directory handles. Skip symlinks, devices and pipes by default. The implementation uses Go's `os.Root`, regular-file checks, nonblocking opens, final-component no-follow checks and identity comparison. Other platforms need equivalent checks. A single-file save may need narrow authority to create and replace a sibling temporary file. Refuse replacement if that authority cannot be safely provided.

### Workspace WebView policy

[Tauri allows registered application commands in all windows by default](https://v2.tauri.app/security/capabilities/). FairEdit grants an [explicit command list](src-tauri/permissions/workspace.toml) only to locally bundled WebViews labelled `workspace-*`. The Rust caller and session checks still apply to each workspace operation. The browser refuses downloads and popups. Native transfers use the file picker. Permission requests delivered to the desktop are denied except for clipboard reads, which keep the platform's normal permission flow.

The [page policy](src-tauri/tauri.conf.json) starts with `default-src 'none'`. Scripts and workers come from the packaged origin. The app keeps inline CSS for editor layout. Lazy imports load bundled code, and workspace data never selects a script URL. The [UI build check](scripts/check-ui.mjs) covers the emitted entry page and JavaScript chunks. The normal desktop build uses packaged resources on every platform.

The page's `worker-src` governs which workers can start. A [file-backed worker needs its own response policy](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers#content_security_policy). The desktop applies `default-src 'none'` to JavaScript responses so each worker runs its bundled code without string compilation, further imports or network fetches. A worker keeps computation off the UI thread. It has no separate OS identity or hard memory limit. Neither CSP nor the command list contains a compromised native process.

Each window starts on `about:blank`. The [native browser policy](src-tauri/src/browser.rs) has ten seconds to install before the desktop can navigate to the packaged index. Failure closes that window. Linux and macOS use WebKit content filters for HTTP, HTTPS, WebSocket and file URLs. On Windows a WebView2 request handler permits the virtual HTTPS hosts for the app and IPC, the blank page and embedded images. Older WebView2 versions can omit worker requests from this hook. CSP also restricts connections that native request callbacks may miss. SSH and transfers use the native backend.

Every window requests a private WebView. Linux and Windows also use separate profile directories under a temporary root owned by this run. Distinct directories let Tauri register its application and IPC schemes on each private WebKitGTK context. Closing a window retires its profile. A normal exit cleans the root with bounded retries for Windows file locks. The [initialization script](src-tauri/src/browser.js) hides unused page APIs for browser storage, file pickers and WebRTC. This is a precaution within the page. Native resource checks and per-window grants remain necessary. Theme preferences come from FairEdit settings.

Keep remote file contents and recovery buffers in memory by default. Avoid local mirrors, content logs and persistent remote caches. OS swap, crash dumps and WebView storage require separate review. No claim of zero disk traces is implied.

### Explicit single-file transfers

The Command Palette builds its choices from enabled application actions at the time it opens. The search field matches only built-in names and categories in the WebView. Terminal names, workspace files and SSH output cannot register commands. The desktop intercepts `updateRemoteService` before workspace dispatch, checks the active connection and uses its fixed endpoint for one independent update at a time. Manual updates compare the remote digest with the bundled manifest on equal dates and refuse later dates. The current daemon and any live terminal sessions continue to run.

[The native transfer commands](src-tauri/src/transfer.rs) check the active connection generation and allow one transfer per window. Each upload requires a native open dialog and a folder grant. Each download requires a save dialog. The remote file name is reduced to a suggested basename. Local paths and transfer blocks stay out of the WebView. A progress channel carries byte counts. A remote peer cannot select a local path by sending an event.

Downloads make one `read` request at a time, verify the offset and length, then compare the source version and size again. The desktop paces large downloads in 2 MiB batches to leave headroom under the 64 MiB/s inbound frame budget. It writes a sibling temporary file, flushes it and publishes without replacing an existing entry. Uploads read one local file, check its size and modification time again and send at most 256 KiB per request. The [upload receiver](faird/upload.go) pins the destination parent, checks sequential offsets and publishes only the declared length. It drops partial uploads on cancellation, disconnect or two minutes of inactivity. A reconnect starts with an empty upload slot. The client never automatically retries an uncertain final publication.

### Passive content previews

- The Go backend recognizes raster signatures in the same 16 KiB sample used for file classification. The [image worker](faird/preview.go) receives an open file as stdin. The parent applies a six-second timeout and permits one concurrent worker. Its 16 MiB input budget and [DecodeConfig](https://pkg.go.dev/image#DecodeConfig) dimension check precede full decoding. The worker uses one immutable input buffer for both operations. A private process contains decoder crashes. The Go runtime memory limit is a soft target.
- PNG, JPEG, BMP, supported WebP and the first GIF frame become a straight-alpha RGBA image. Source limits are 16,777,216 pixels, reduced to 4,194,304 on 32-bit targets, with a maximum source dimension of 32,768. Output is at most 2,048 per edge and 1,048,576 pixels total. For SSH and local pipes the pixels travel as zlib-compressed bytes in base64. Rust checks dimensions and format, inflates at most one byte beyond the expected buffer size and requires an exact match. The client uses `putImageData`. Image files, SVG and MIME guesses never become browser image URLs.
- Markdown uses [Marked's lexer](https://marked.js.org/using_pro#lexer) in a disposable worker with a 1.5-second deadline. The worker caps source size, table expansion, recursion and total nodes. The renderer builds an allowlist of DOM nodes and uses [text sinks](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html#safe-sinks). HTML is literal. Link destinations are discarded. Each inline raster load requires a click, a relative path inside the same grant and the same preview checks. At most four inline images are displayed per preview.

## SSH transport and reconnects

On desktop, before requesting a remote command, start the trusted OpenSSH client with `-N -T`, disabled forwarding and a bounded, private diagnostic pipe. Wait for successful key exchange and read the [server identification](https://www.rfc-editor.org/rfc/rfc4253#section-4.2). SSH defines a software version and optional comments. Neither the kernel nor the CPU is guaranteed. A Windows marker stops here. All other valid identifications, including generic OpenSSH and Dropbear, proceed to `/bin/sh` and `uname` with a system search path. A Windows SSH server that omits the case-insensitive `windows` marker can be misclassified. An unreadable diagnostic stream, host key error or timeout stops setup. Requesting a [prompt](https://www.rfc-editor.org/rfc/rfc4254#section-6.5) would start a shell and could run startup files.

This is a platform hint for avoiding accidental commands, not a security guarantee. A server can misreport its identity. The preflight and subsequent connections use the same trusted local SSH configuration and strict host key checks on separate connections. Never expose the diagnostics to a workspace. Recheck the identification on reconnect and skip the install step for a resumed session.

Use system OpenSSH with [`ssh -T`](https://man.openbsd.org/ssh.1) and the fixed command `exec "$HOME/.fairedit/faird" --bridge` after installation. This gives the protocol a binary stream, host verification and user authentication without another network port. Paths travel in messages. The SSH transport has **no PTY**. Each interactive shell gets its own [PTY](https://man7.org/linux/man-pages/man7/pty.7.html) inside the workspace.

The [SSH transport](src-tauri/src/ssh.rs) lives for one connection. The [workspace daemon](faird/session_linux.go) owns the terminals and its own retention deadline. Replacing a lost connection can therefore reattach to running shells without replaying commands.

1. A new workspace gets its own daemon. The bridge creates a randomly named socket in `/tmp/fairedit-sessions-<uid>` and passes the listening socket on descriptor 3. It checks the directory type, owner and `0700` permissions. The daemon starts a new session with its standard streams disconnected. The bridge and daemon check the peer UID with `SO_PEERCRED` before exchanging workspace data.
2. The unprivileged bridge processes any directory queries, validates the bounded attachment request, connects to the session socket and copies both directions. The daemon owns the pinned workspace root, save lock and PTYs. The bridge can disappear without transferring PTY ownership. Data frames are the only stdout traffic after bootstrap. The desktop discards SSH stderr and reports bounded errors.
3. The public socket selector and secret ticket are independent. The client stores the ticket in Rust memory only. Resume requests travel inside the existing framed protocol. No ticket goes to the WebView, shell command line, environment or project settings. Every attachment gets a new message channel and a fresh set of handles. Live updates replace the installed file atomically while the current daemon continues running.
4. Control, terminal, search, Git, previews and reads share one SSH stream. Separate request slots protect control traffic from a busy worker pool. A large frame already in the pipe can still delay following frames. Chunking and independent bulk streams are options if slow-link measurements justify them.

### Sessions across devices

The authenticated Linux account owns the FairEdit sessions it creates with `account: true`. Both sides of the Unix socket verify the effective UID. Any device signed in to that account on the same server can select these sessions. A private session without that flag is excluded from discovery and switching. There is no additional network listener, session database or ticket file.

The host page and SSH status menu request a [session list](faird/sessions_linux.go) over their existing connection. The bridge or attached daemon examines at most 256 directory entries and asks live sockets for status within a one-second scan budget. Each probe has a short timeout. Return up to 64 rows and flag incomplete scans. Sort detached sessions by time remaining before connected sessions. The daemon rounds its remaining monotonic lease up to seconds. Zero means connected. The [session list](frontend/src/Sessions.ts) counts down locally and disables expired rows. Queries leave the lease unchanged.

Native code retains the IDs and generations for the latest list in each window. The WebView receives temporary row keys, paths, terminal counts, current-window flags and remaining seconds. Selecting a row checks the listed generation. A manual **Reconnect** can also select the current window's own session by ID. An open workspace stays active when the user chooses a different session. The selection goes to a separate window.

One daemon loop serializes changes of controller. It stops reading the old connection, sends a best-effort `sessionMoved` notice, retires the old attachment, rotates the ticket and increments the generation. The previous window stops retries. A sleeping window that missed the notice learns the same result when its automatic resume presents the retired ticket. Only explicit selection or manual reconnection may switch devices. Editor models and forwarded ports belong to the original desktop window.

### Session retention after disconnect

The SSH status menu changes only the attached session. The connection reader processes `setRetention` in wire order before any following detach. The server accepts 1,800, 28,800 or 604,800 seconds. Both the desktop and the daemon default to 28,800 seconds for a new session. Switching devices and reconnecting preserve the selected duration. The server includes the current duration in every successful attachment. The client checks it against the same choices and uses the confirmed value for its retry deadline.

| Event | Server action |
| --- | --- |
| New workspace | Allocate a session ID and a single controlling connection. Keep workspace sessions distinct even for the same account and directory. |
| Transport EOF, missed heartbeat deadline or **Disconnect** | Drop the connection. Start the selected deadline on the server's monotonic clock. Stop searches, directory watchers and Git workers. Retain the root, save lock, PTYs and bounded terminal history. Unsaved text stays in desktop memory. |
| Successful resume before expiry | Cancel the deadline, increment the connection generation, issue fresh handles and restore live terminal views. Recheck file revisions. |
| Failed resume or background shell output | Leave the deadline unchanged. A connected, idle user has no disconnect deadline. |
| Deadline reached or `endSession` | Reject further resumes, close PTYs, signal the shells, release the workspace and exit. Coordinate saves in their commit phase. Jobs that independently detach from the terminal can outlive it. |

The client sends a heartbeat every 12 seconds. The daemon allows a 60-second read interval and a 15-second write deadline. After transport loss the client retries with backoff from 1 to 30 seconds during the selected retention period. A manual disconnect cancels these retries. Reconnect repeats SSH authentication and verifies the session identity, root and generation. A previous half-open connection can delay automatic recovery until its read deadline. Explicit selection can proceed while that connection is still present. Restarting the desktop loses its automatic resume ticket. The user can still select a retained session before it expires.

The server clock starts when the server detects detachment. A lost network may take a heartbeat timeout to detect. Advertise the retention policy on connection. If [logout policy](https://man7.org/linux/man-pages/man5/logind.conf.5.html) kills session processes, a detached process alone cannot guarantee survival. Use an approved user service with sufficient lifetime where available. Report limited persistence otherwise. Never change login policy automatically. Host reboot, daemon failure and the shell exiting can end a terminal early.

### Forwarded ports

A forwarded port connects programs on the user's computer and the host, so only the user opens one. [Native code](src-tauri/src/ports.rs) owns the list for each window. The WebView sends a direction and port numbers. It cannot name an address, a host or an SSH option.

| Direction | Listens on | Connects to | Consent |
| --- | --- | --- | --- |
| **L** | `127.0.0.1` on this computer | `localhost` on the host | An action in the SSH panel |
| **R** | `127.0.0.1` on the host | `localhost` on this computer | A native question for each new port |

- **Separate connections.** Each port runs its own OpenSSH process, so bulk traffic stays out of the workspace stream. A fixed remote command prints a marker once the port is listening and ends when the desktop closes its input. A window holds up to 16 ports.
- **Existing configuration.** OpenSSH clears either every forward or none. Read the resolved configuration first and refuse to start if it contains a forward. Otherwise an unrelated port could open without the user asking.
- **Loopback on the host.** A server with [`GatewayPorts yes`](https://man.openbsd.org/sshd_config#GatewayPorts) replaces the requested address with every interface. After opening R, read the host's listening sockets and close the port unless it uses `127.0.0.1`. The host's network can reach the port during that check.
- **Lifetime.** Ports close when the window closes, loses its session or switches to a single file. A reconnect restores the approved list without asking again. Stop the process explicitly, because OpenSSH outlives its command while a forwarded connection is open.
- **Discovery.** The [workspace service](faird/ports_linux.go) reads listening sockets from the kernel without connecting to them. The panel asks when it opens, after a reconnect or on an explicit refresh. It never polls. A listed port is only a suggestion.

Any program on the listening side can use an open port. Browsers share cookies between all ports of `127.0.0.1`, so a page from a hostile host can read cookies that another service set there.

### Terminal ownership and screen recovery

Use [xterm.js](https://github.com/xtermjs/xterm.js) as a bundled terminal component. Unix hosts use a PTY. Local Windows sessions use [ConPTY](https://learn.microsoft.com/en-us/windows/console/creating-a-pseudoconsole-session) and the system command processor. Input and output use separate pipes, and closing the console runs independently of output draining. **Open Terminal** explicitly opens a shell on the selected workspace host. The service caps a session at six PTYs. The desktop reserves one slot for an independent bottom panel and allows five terminal tabs alongside files. Each tab owns a separate xterm instance, stream position and input queue. A hidden terminal remains mounted and keeps its last useful dimensions. The workspace process retains the PTY master and continues draining output during a disconnect. The shell keeps its working directory, environment and foreground job. **Hide Panel** leaves terminals running. **End Terminal** closes that terminal only.

- **Permissions.** A shell can act with the account's privileges beyond a file grant. Require an explicit user action through trusted UI. Isolate the terminal view and bind its input to one terminal on one endpoint. A remote window cannot start or type into a local shell. No project setting or server reply can launch a terminal. Treat output as untrusted even during recovery. Disable file transfers, automatic URL opening and host commands. Follow the [xterm.js security guidance](https://xtermjs.org/docs/guides/security/).
- **Clipboard.** Only a copy or paste action by the user can reach the clipboard. Output can offer text through [OSC 52](https://invisible-island.net/xterm/ctlseqs/ctlseqs.html). A visible terminal holds the latest offer like a selection, up to 1 MiB encoded and without control characters. Typing or clicking in that terminal discards it. A clipboard query gets no reply. On Windows, **Ctrl+C** takes an offer only from a program that tracks the mouse. The key still reaches that program, so output cannot block an interrupt.
- **Output.** The daemon drains each PTY into a 2 MiB circular byte buffer. Each terminal has independent credit for up to eight unacknowledged 8 KiB chunks. The native bridge and the UI bound early output until the start or resume response supplies its ID. Closing a terminal releases its slot immediately even when the renderer has stopped sending acknowledgments. The frontend grants credit after [xterm.js processes each batch](https://xtermjs.org/docs/guides/flowcontrol/). Sequence numbers are absolute byte offsets.
- **Workspace paths.** On Ctrl-hover (Cmd on macOS), [path detection](frontend/src/terminalPaths.ts) examines one bounded logical line of displayed cells, including soft wraps. Hover performs no I/O. On click, recheck the same target, strip the exact workspace prefix from absolute paths and resolve relative paths from the open root. Reject URLs and parent traversal. The same workspace grant and link checks apply to the resulting file or folder. Escape sequences cannot supply link targets.
- **Resume.** Every attachment reports existing terminal IDs and panel placement. The window keeps matching xterm instances, drops closed views and uses `termResume` to display new ones without starting a shell. The server sends bytes following the last enqueued offset, or replays the bounded history for a new view. The client marks gaps explicitly and suppresses input while replay catches up. Late acknowledgments belong to the old connection. A truncated byte stream cannot reconstruct every full-screen terminal mode. A host-side screen model and snapshot protocol remain future work.
- **Input.** Disable typing into a disconnected terminal. Never queue commands for later execution or automatically replay uncertain keystrokes, pastes or Enter. Restore the screen before accepting fresh input. A lost acknowledgment cannot tell the user whether a command ran.

## A protocol with bounded work

Send operations to the machine holding the files. A directory search takes one request and a stream of matches. No per-file network round trips are required.

| Operation | Request | Response |
| --- | --- | --- |
| Discover sessions | `sessions` | Account sessions with remaining seconds, terminal counts and a partial flag |
| Connect | `attach`, `ping`, `setRetention`, `detach`, `endSession` | Version, workspace identity, session ID, ticket, generation, terminal views and retention |
| Terminal | `termStart`, `termResume`, `termInput`, `termAck`, `termResize`, `termClose` | Shell identity, sequenced output and exit notifications |
| Select a remote root | `browse` | A bounded page or an explicit file selection before attachment |
| Browse | `list`, `release`, `watch` | A page of entries, cursor, paused watches or change notifications |
| List host ports | `ports` | Up to 256 listening TCP addresses for the SSH panel |
| Settings | `readSettings`, `saveSettings` | Account or folder overrides, directory key and revision through the native settings command |
| Change entries | `create`, `mkdir`, `inspectEntry`, `rename`, `delete` | Entry type, confirmation version and count or operation result |
| Upload | `uploadBegin`, `uploadWrite`, `uploadFinish`, `uploadCancel` | Native-only acknowledgments for one temporary file per SSH connection |
| Find | `search`, `cancelSearch`, `clearSearchCache`, `findInFile` | Bounded result batches, snippets, counters or an in-file position |
| Inspect Git | `git` | Status snapshot, history key and subsequent `gitDirty` notifications |
| Browse commits | `gitHistory` | Up to 50 summaries, a continuation cursor and push states for the loaded rows |
| Inspect a commit | `gitCommitFiles` | Selected parent, commit message and up to 2,000 changed paths |
| Compare paths | `gitDiff` | Patches for up to six paths or one page of an explicitly expanded file |
| Read | `open`, `stat`, `read`, `previewImage` | File version, optional log hint, bounded content, byte range or compressed raster pixels |
| Save | `save` | Updated version and size or an error |

Protocol 1 uses a four-byte big-endian length followed by UTF-8 JSON. Frames have a 16 MiB hard cap. The desktop accepts at most 8 MiB per SSH response and checks message structure, sizes and operation-specific limits. Initial bridge requests are limited to 16 KiB. The desktop caps pending RPCs at 64 and the writer queue at 48. Native stream accounting limits terminal credits, search hits and subscriptions independently of the peer. The frontend batches terminal input behind a single request and caps the pending batch at 1 MiB. Disconnection invalidates the pending batch. Every connection has a distinct native generation. An unknown packet never invokes desktop commands.

The following scheduling improvements are design goals beyond the current fixed concurrency limits.

**Keep interaction independent.** Typing, tab switching and cancellation never wait on a round trip. Reserve capacity for control messages, visible text and edit acknowledgments. Schedule directory pages next, then Git, search, indexing and prefetch. Interleave small frames to avoid filling the pipe with one large result. Bound queues, memory, CPU, handles and worker counts per session and globally. Never hold a shared document lock across I/O.

**Let the consumer set the pace.** Replenish byte credit only after the UI consumes a batch. Use targeted [Tauri channels](https://v2.tauri.app/develop/calling-frontend/#channels) for ordered delivery and implement flow control in the application. Suggested starting limits are 256 entries or 64 KiB per directory page, a 64 KiB initial text window, 1 MiB of unconsumed replies per connection, and 2,000 hits or 2 MiB of search summaries. Stop at the first applicable limit. These are proposed budgets. Decoded memory and UI work need separate limits.

**Cancel locally first.** Retire obsolete requests immediately and ignore late replies. Check deadlines between chunks. A canceled Go context cannot force an arbitrary blocking system call to return. Isolate risky operations in workers, stop scheduling on timeout and cap stranded workers. Keep window shutdown independent of worker exit. Save cancellation has separate rules below.

Distinguish complete, partial, stale, canceled, failed and unavailable results. Only a completed scan of the stated scope can justify “no matches” or “clean”.

## Directory browsing, search and Git

### Show the first directory page immediately

Enumerate one level with an expiring cursor. Return names and cheap type information first. Fetch sizes, timestamps and Git badges independently. Render only visible rows and a small margin. Bound cached pages on both sides. A directory mutation or expired cursor may require a refresh and another walk.

Sort a small directory once enumeration finishes. For a million entries in one directory, read bounded batches in directory order with [`File.ReadDir(n)`](https://pkg.go.dev/os#File.ReadDir) for positive `n`, label the listing as unsorted, and offer name filtering at the source. Sorting individual pages cannot deliver global ordering. Give up exact totals and arbitrary scrollbar jumps if they require collecting every name. Expand a deep tree only on demand.

### Link handling and workspace changes

An explicit initial path can resolve to its canonical location when the user selects the workspace. Inside the grant, [`os.Root`](https://pkg.go.dev/os@go1.24.4#Root) confines relative names but permits links that stay within the root. FairEdit checks parent components and the final file type separately. A remote picker selection also carries its expected kind. A stale selection cannot silently turn a single file into a folder.

| Operation | Symbolic link handling |
| --- | --- |
| Explorer and SSH selection | Use the directory entry type to label links. Do not resolve the target for listing, completion or sorting. Disable opening links and special files. |
| Reading, finding, previewing, editing and transferring | Reject linked paths within the workspace. Verify ordinary files across open. Uploads pin a checked destination parent. Existing download destinations include dangling links. |
| Name, byte, hex and regex search | Exclude links before dispatching work. Each content worker holds at most one verified parent root for sibling files. The worker checks the final entry and file identity against that handle. |
| File notifications | Reject linked watch paths. Use manual refresh when a macOS directory watch could open linked or special children. |
| Git | Compare mode `120000` entries by their literal link bytes. The worker reads up to 4,096 bytes using a pinned parent and checks identity again. It never opens the target to compute the link's blob ID. Respect local `core.symlinks=false` checkouts. Report type changes with `T`. A linked parent makes its tracked descendants absent from the worktree. |
| File management | Refuse linked paths, special files and Git metadata. Recursive deletion rejects a tree containing any of them before removing the first item. |

[File operations](faird/operations.go) share the save lock. Creation uses exclusive creation. Moves use the platform's no-replace primitive with pinned parents. A delete request needs a fresh confirmation token over the ordered subtree. Each planning pass has limits of 4,096 entries including the root, 48 levels beneath it, 2 MiB of path names and three seconds checked between entries. The execution pass checks each identity and removes children first. A concurrent change or I/O failure can leave a partially deleted tree. The UI reports progress on failure and refreshes the view. These checks cannot make grouped removal transactional or prevent all races with independent filesystem writers.

### Refresh Explorer

Put an always-available circular arrow button labeled **Refresh Explorer** at the top right of the file list, following the [VS Code Explorer action](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/files/browser/views/explorerView.ts#L1141). Give it a tooltip and accessible name. Show **Manual refresh** when a directory has no live watch.

Refresh the visible directory levels from disk in bounded pages. Retire stale cursors, preserve expansion and selection where possible, and coalesce repeated clicks. Request visible Git badges independently, bypassing the five-second delay. Keep open editors and unsaved buffers intact. Refresh works without any watches, never starts a recursive scan and never re-enables a suppressed watch by itself.

### Spend watches on visible, quiet directories

Make watch decisions on the machine holding the files. A remote session sends coalesced changes over SSH. The desktop never subscribes to a local path supplied by a remote watcher.

| Situation | Policy |
| --- | --- |
| Active view | Prefer open document parents within the grant, essential Git metadata and the current directory. Share shallow watches across subscribers in the same process and grant. Release unused watches on collapse, navigation or detach. |
| Large, quiet directory | On Linux a single shallow watch can cover direct changes even in a very wide directory. On backends that open individual entries, use manual refresh unless a bounded listing shows the directory fits the descriptor budget. Never enumerate a directory just to decide whether to watch it. |
| Known high-churn output | Skip automatic watches inside generated output, dependency caches, Git objects and Git logs. Keep these paths browsable. |
| Unexpected event flood | Count events per watched directory before filename filtering and Git debouncing. Remove the watch when the rate stays above budget or its pending changes repeatedly overflow. Mark that directory stale and switch to manual refresh. Do not replace it with a polling loop. |
| Insufficient resources | Drop low-priority watches first. If a watch cannot be established, continue in manual mode. Reserve descriptors for files, PTYs, pipes and SSH. Never change system limits automatically. |

Keep watch admission separate from refresh scheduling. A debounce timer reduces recomputation while the kernel continues to queue notifications. When one busy file floods its parent watch, remove the parent watch. Recheck open documents on focus and before saving, even with automatic refresh disabled. After a cooldown, a later visit can try one new watch. Back off after repeated failures. Keep suppression state bounded and shared by subscribers so collapsing and expanding a node cannot start a retry loop.

The [macOS fsnotify backend](https://github.com/fsnotify/fsnotify/blob/v1.8.0/backend_kqueue.go) can enumerate and open the children of a watched directory. Before registration, the workspace and Git processes each sample at most half of their capped descriptor budgets, at most 128 names. A wide directory receives no new watch. This limits admission cost. A directory that grows after registration can still consume additional descriptors.

On Linux, [`ulimit -n`](https://man7.org/linux/man-pages/man2/getrlimit.2.html) limits open descriptors per process. [Inotify](https://man7.org/linux/man-pages/man5/proc_sys_fs_inotify.5.html) separately limits instances and watches per user and queued events per instance. Share a bounded set of watcher instances across paths. On macOS and BSD, [fsnotify's kqueue backend](https://github.com/fsnotify/fsnotify#kqueue-macos-all-bsd-systems) can require a descriptor for each entry in a watched directory.

Treat [`EMFILE` on watcher creation](https://man7.org/linux/man-pages/man2/inotify_init.2.html) and [`ENOSPC` on watch registration](https://man7.org/linux/man-pages/man2/inotify_add_watch.2.html) as signals to suspend new registrations. Keep healthy watches running. An event queue overflow has a different scope. Mark every subscription on the affected instance stale, then recover only visible data. The [VS Code Linux guide](https://code.visualstudio.com/docs/setup/linux) documents this class of watch exhaustion in large workspaces.

### Search where the files live

Filename and workspace content searches use saved files. In-document search uses the current logical revision, including accepted edits. Check the version before jumping to a hit. Report skipped files, ignored directories, truncated results and unsupported encodings.

The [directory walker](faird/search_walk.go) skips Git metadata, symlinks, special files and noisy directories. The [content filter](faird/search_filter.go) checks extensions before requesting file metadata, then checks the size limit before opening a file. The default and maximum size are 32 MiB. A binary signature in the first 16 KiB can rule out a file with a misleading name. Cache up to 4,096 of these exclusions in memory and check the file version on reuse. Manual refresh clears the cache.

[Literal search](faird/search_bytes.go) compares the UTF-8 query to raw bytes. Only the 26 ASCII letter pairs participate in case folding. Hex search accepts an explicit byte sequence and shares the same file filter. The default literal path has no statistical encoding detection. Regular expressions use UTF-8 by default and can opt into per-file encoding detection.

The [search panel](frontend/src/Search.ts) cancels the previous query on each edit and waits 200 ms before starting the next scan. Up to four workers send the first result immediately and batch later hits. The service stops at 1,000 results or 45 seconds. The UI labels incomplete results so the user can refine the query.

Use a bounded Go directory walker, literal matching and [Go regular expressions](https://pkg.go.dev/regexp) on bounded lines. Limit traversal depth, parallelism, expression complexity and snippet size. For very long lines, support a bounded literal pattern across fixed-size blocks with an overlap of the pattern length minus one byte. Deduplicate by match start. Skip multiline regular expressions and expensive decoding when they exceed the budget. Return offsets and short excerpts even if a single line spans gigabytes.

### Show Git status for the current directory

Read Git data directly in Go on the machine holding the worktree. Use [fsnotify](https://github.com/fsnotify/fsnotify#faq) to invalidate cached answers. Compute each badge from a fresh comparison of its inputs. Neither a Git installation nor a shared Git library is required. The tradeoff is partial status on repositories outside the supported subset.

The [index reader](faird/git_index.go) handles versions 2–4, and the [object reader](faird/git_objects.go) resolves loose and packed objects in ordinary SHA-1 worktrees. The [patch worker](faird/git_patch.go) computes line changes from decoded text. The [test fixtures](faird/git_test.go) use the system Git executable to create reference repositories. The desktop starts its own [`faird --git-server`](faird/git.go) for these read-only operations.

```text
Directory view  <---- versioned status batches ----  faird
                                                      |
                                        private stdin and stdout
                                                      |
                                              faird --git-server
                                                /           \
                                  metadata watches       bounded reads
```

#### Isolate the work

Launch the same executable with `--git-server` on demand. Keep a worker warm while a worktree has visible subscribers. The worker owns repository discovery, metadata watches and the read-only parser. Reuse the directory browser's existing working-file events. Keep the worker's pipes separate from SSH and the PTYs. Drain stderr into a bounded buffer.

Grant the worker read access only to the authorized worktree and its permitted Git metadata. Resolve [gitfiles and common directories](https://git-scm.com/docs/gitrepository-layout) inside this grant. Never follow a reference, config include or object alternate outside it. Do not run Git, hooks, filters, credential helpers or network fetches. Keep secrets, session sockets and terminal handles out of the worker. If confinement or required metadata is unavailable, report the affected fields as unknown.

Bound worker count, memory, CPU, output and job time. Cancel obsolete jobs. A timeout immediately retires the request. If the worker fails to respond, terminate it, close its pipes and reap it asynchronously. Count stuck processes against the limit and suspend retries after repeated failures. A new worker starts with a fresh generation. Its predecessor's replies cannot update the UI.

#### Load history on demand

The first visible history page starts an independent `--git-server` worker. The worker follows commit parents from HEAD, reads neither trees nor changed files for history, and stops after 1,000 rows. The desktop keeps only the loaded summaries and renders a small window of rows. Ordinary saves leave the history and scroll position intact. A change to HEAD, the selected tracking ref or its tip invalidates the walk. Reusing a cursor across that change fails.

The worker caches up to 1,256 immutable summaries by object ID across walks. This covers the displayed commits, 128 pending tips and 128 additional comparison reads. Each summary holds a message of up to 512 bytes, an author of up to 96 bytes, a timestamp and up to 16 parent IDs. Inflated objects, trees and diffs stay out of this cache. Detaching the workspace releases both Git workers.

Compare just the configured tracking branch under `refs/remotes/<remote>/<branch>`, or `origin/<branch>` for an unconfigured branch. Local and SSH workspaces both use the refs on the workspace host. Mark commits reachable from that tip as pushed. An unfinished path in the remote ancestry can still reach an unknown commit. Only classify that commit as unpushed if it descends from every unfinished path's tip, or the remote walk is complete. Each page can refine earlier unknown results. When all results are known, group the rows by push state, keeping their relative order within each group. Draw at most one divider.

#### Review a commit or the working tree

Keep comparisons on the workspace host. A third Git worker starts only on the first comparison, runs separately from the status and history workers, and retires after 90 seconds of inactivity. It retains at most one historical path map, the last parsed index and one explicitly requested paginated patch. Worktree comparisons use the status view's paths and check the HEAD revision again. History requests choose a parent by index within the verified commit. Equal tree IDs prune untouched subtrees. The file list stops at 2,000 paths, a 192 KiB path budget or the traversal limits. Compare link text without traversing the link.

For a page of 20 files, send batches of up to six paths with one request in flight. The worker reads and decodes bounded blobs or checked regular files. It trims unchanged ends, runs a distance- and time-limited Myers line comparison, and returns hunks with three lines of context. A 256 KiB automatic input budget per side, a 400-row page and an 80 KiB patch text budget keep large changes out of the initial response. An explicit expansion permits up to 2 MiB per input on the host. When the edit distance exceeds the manual budget, label the changed middle as a coarse replacement. Keep binary or unsupported inputs out of the patch renderer. Enforce independent row and byte limits in Rust before passing SSH replies to the WebView.

The view renders text nodes in unified or split columns. It stops automatic expansion at a combined row and text budget. Selecting another commit discards queued work and ignores stale replies. The editor comparison uses a separate read-only Monaco diff between two small snapshots on the client. Unsaved text stays out of Git RPCs.

#### Watch the inputs to each comparison

Apply the same [watch policy](#spend-watches-on-visible-quiet-directories) to Git metadata. Subscribe to eligible parents before reading the first snapshot and filter by name so atomic file replacement preserves coverage. For skipped parents, label results as snapshots and revalidate inputs on manual refresh. Skip recursive watches on the repository, object store and reference tree.

| Input that changed | Refresh |
| --- | --- |
| Worktree root's `.git` entry or `commondir` | Recheck the authorized layout and rebuild affected watches |
| Worktree Git directory's `index` | Reopen the published index and invalidate index-dependent comparisons. Ignore intermediate `index.lock` writes. |
| `HEAD`, its current branch ref, the selected remote-tracking ref or `packed-refs` | Resolve the tips again, update the active watches and refresh affected comparisons |
| Direct entries of the visible directory, or a successful FairEdit save | Recheck only affected working paths. An ordinary edit can leave all Git metadata untouched. |
| Applicable `.gitignore`, `.gitattributes`, repository config or files in `info/` | Reevaluate dependent rules and affected paths within the grant |

[Linked worktrees](https://git-scm.com/docs/git-worktree#_refs) have private HEAD and index files and usually share branch refs. Key caches by worktree identity. Watch the actual parent of the active ref, including nested branch names. If a parent is missing, watch the closest existing ancestor and rebind as directories appear. A detached HEAD has no active branch to watch. An unborn branch has an empty baseline only when its absence is established.

#### Debounce automatic Git refreshes for five seconds

The current desktop schedules refreshes in the TypeScript Git view for both endpoints. A future design could use one timer per visible worktree in `faird --git-server`. Drain events immediately, mark affected badges stale and merge changed paths into a bounded set. If the set fills, replace it with one visible-scope invalidation. Restart the **5-second** timer on each relevant change. Saves at 0, 2 and 4 seconds produce one refresh at 9 seconds. An idle worktree with reliable notifications schedules no scans.

- The initial snapshot and explicit **Refresh** bypass the timer. Merge any pending changes into the request and disarm the old timer to prevent duplicate scans. Directory listings, file saves and terminal input stay independent of this delay.
- For continuous writes, propose a **30-second maximum wait** from the first pending change. Refresh only the affected visible paths. Allow one running refresh and one pending batch per worktree. Changes during a scan enter the next batch.
- Track revisions per dependency. Discard superseded results before publishing. Send only changed badges and coverage. If a subscriber misses a revision, request a fresh visible snapshot.

On [queue overflow or lost watches](https://man7.org/linux/man-pages/man7/inotify.7.html), mark affected status stale. Coalesce recovery for active watches into one visible refresh. Suppressed directories stay manual. Reconcile eligible stale views on focus, navigation or reconnect. Cancel the timer and release watches when the last view detaches.

#### Derive status from three inputs

| Badge | Evidence |
| --- | --- |
| Tracked or conflicted | A validated index entry and its merge stages |
| Staged | Compare the HEAD tree's path, mode and object ID with the index |
| Unstaged | Compare index entries with working files under the applicable Git rules |
| Untracked | A present path missing from the index and permitted by the applicable [ignore rules](https://git-scm.com/docs/gitignore) |

Keep staged and unstaged fields independent. For example, start with a clean tracked file. Save a change, stage it in the terminal, save a second change, then commit just the staged version. The file should progress through unstaged, staged, both, and finally unstaged. Editor changes still in memory belong to the tab's unsaved indicator.

Query the union of visible names and relevant index and tree entries so deletions survive in the change list. Show only known changes under collapsed directories. An unvisited subtree, an unsupported comparison and a timed-out scan cannot establish a clean result.

#### Bound the cost of direct reads

1. **Index.** Start with ordinary [Git indexes](https://git-scm.com/docs/gitformat-index). Stream a validated index once per revision. Retain visible entries, bounded summaries and sparse lookup checkpoints. Version 4 path compression requires the previous name at a checkpoint. Check size, entry count, object format, extensions and checksum. Discard an index replaced during the scan. A cold lookup may still cost a full sequential pass. Reuse the same snapshot across ordinary worktree edits. Reserve [go-git's whole-index decoder](https://pkg.go.dev/github.com/go-git/go-git/v5/plumbing/format/index#Decoder.Decode) for inputs that fit the memory budget.
2. **HEAD.** Resolve loose and packed refs. Walk only the commit and trees leading to the requested directory. Cache immutable objects by object ID within the grant. Support loose objects and bounded [pack lookups](https://git-scm.com/docs/gitformat-pack) with limits on expanded bytes and delta depth. A missing object leaves the staged column unknown.
3. **Working files.** Treat size and timestamps as hints. The index stores only the low 32 bits of file size, and [matching metadata can hide an edit](https://git-scm.com/docs/racy-git). Prioritize visible paths with write events or ambiguous metadata for content checks. Respect the byte budget and supported Git normalization. Skip automatic full reads of large files. If a comparison requires an external filter or inaccessible rules, leave it unknown.
4. **Coverage.** Initially defer split and sparse indexes, reftable, submodule traversal and rename detection. Unsupported index formats invalidate all index-dependent fields. Show renames as a deletion and addition where both sides are known. Use [Git porcelain v2](https://git-scm.com/docs/git-status) as a comparison reference in controlled test repositories only.

## Text editing and very large files

[Monaco](https://github.com/microsoft/monaco-editor#concepts) supplies the editor used in VS Code. It handles input, selection, multiple cursors, undo and syntax coloring. A model holds the text it edits. [Upstream large-file optimizations](https://github.com/microsoft/vscode/blob/main/src/vs/editor/common/model/textModel.ts) skip expensive operations but do not provide a remote random-access document. Use a separate document layer, taking inspiration from [EmEditor's ability to open and save a portion](https://www.emeditor.com/text-editor-features/large-file-support/large-file-controller/). Matching its speed or capacity remains an open performance question.

**Large files open read-only on both local and remote hosts.** There is no soft wrapping or syntax highlighting in this mode. The desktop chooses the view from the available size, line and layout budgets. It can switch to the viewer as soon as a limit is exceeded, without a full preliminary scan.

| Case | Initial view |
| --- | --- |
| Ordinary local file up to 2 MiB within the editor budgets | One editable Monaco model if the user has write access |
| Ordinary remote file up to 256 KiB within the editor budgets | A Monaco model held in memory |
| Large file, extremely long line, or remote file with unloaded ranges | Dedicated read-only viewer. **Edit Region** is a future feature |

The [open path](faird/files.go) samples up to 16 KiB. The [encoding detector](faird/encoding.go) starts from UTF-8 and checks byte order marks, binary signatures and byte patterns before asking the statistical detector about ambiguous text. A file within the size budget still goes to the viewer if it exceeds 60,000 lines or 16 KiB per source line. Lossy decoding leaves the editor read-only.

The [viewer](frontend/src/Reader.ts) reads a 64 KiB window plus a small decoding overlap. It can seek to the end immediately. Scrolling through the entire file can eventually transfer all its bytes. Hex view maps 16 bytes to each row. In-file search runs on the host and returns a continuation position after a four-second scan budget.

An ordinary save checks the version of the original bytes, re-encodes the text and enforces the same size and line limits. It writes a temporary sibling and preserves the original byte order mark, mode and supported user attributes. Mixed line endings require explicit confirmation before normalization. A concurrent writer can still race the final version check and rename.

### Follow End

Large text viewers can start at the tail based on a log filename or a hint from the existing encoding sample. The desktop requests the optional `logHint` field on `open`. The host looks for timestamps or log levels on at least three of the first six lines of the sample. Earlier desktops receive the original reply shape. A search position takes precedence over automatic following. Editor and binary views never enter this mode.

Only the visible following view checks the selected file. It uses the size from `open` for the first read, then waits 750 ms after an update before the next `stat`. A failed update retains the previous display and backs off to two seconds. The viewer uses the same file grant on local and SSH connections, including single-file windows with no directory watch. No directory scan, shell, subscription or persistent cache is needed. Pausing freezes the displayed page or lets the first page arrive. Hiding the view and disconnecting retire pending updates.

The viewer treats the observed byte count as an append-only prefix. It reuses overlapping bytes, requests only the missing suffix and decodes the bounded window again so partial characters and line endings can finish on the next update. A jump larger than the window skips directly to the latest bytes and labels the gap. A decrease in size invalidates the buffer. Equal-size overwrites and truncation followed by rapid regrowth between observations can go undetected.

For this view, `read` and `findInFile` take an explicit `appendLimit` in place of a version. The workspace host checks that the selected file still covers the prefix before and after the operation and bounds reads to that prefix. Paused browsing and search keep the last displayed limit. Normal versioned reads, downloads and saves retain their existing checks.

### A small dedicated renderer

Build the viewport in TypeScript and let the system WebView shape and paint text. Reuse a pool of fixed-height DOM rows for the screen and a small margin. Set [`white-space: pre`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/white-space) and assign plain [`textContent`](https://developer.mozilla.org/en-US/docs/Web/API/Node/textContent). This preserves spacing and lets the browser handle font fallback, text selection and copying within the rendered text. A [canvas](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/canvas#accessibility) would require additional work for selection and accessibility. Revisit that choice only if measured layout cost warrants it.

- Keep a 64-bit byte anchor and a small pixel offset. Dragging the scrollbar maps a fraction of the file to a byte position. Wheel and keyboard movement use nearby row boundaries. Avoid a DOM element as tall as the file.
- Move horizontally along long lines. If one line exceeds the layout budget, render a bounded fragment with continuation markers at its edges. Fetch adjacent fragments on demand. Break oversized lines into display rows at a 16 KiB source-byte limit. Keep multibyte characters intact and mark continuations. Display rows do not insert line breaks into the original file. Avoid assuming one byte, character or tab equals one display cell.
- Limit selection and copy to available text in the first release. Indicate when a selection reaches a boundary. **Select All** must never trigger a full download. Search runs on the workspace host and jumps to the matching byte range.

Opening the viewer allocates no Monaco model, undo history, syntax worker or edit buffer. The backend opens the source for reading and rejects edits and saves on the read handle. Typing, pasting, saving, reloading or reconnecting cannot switch the viewer into edit mode.

### Read a window

1. Open a seekable regular file. Return a handle, revision, size and a small sample. Use [`File.ReadAt`](https://pkg.go.dev/os#File.ReadAt) and checked 64-bit offsets. Pass offsets through JavaScript as decimal strings or BigInt. Limit bytes and displayed lines independently.
2. Map the beginning, end, percentage and search hits to byte positions. Keep only the latest scroll request. Use small overlaps to resolve UTF-8 and CRLF boundaries. Mark fragments of very long lines instead of scanning arbitrarily far for a newline.
3. Keep a bounded sparse line index on the workspace machine. Show byte position or percentage where the index has no coverage. An exact jump to line N may require a cancelable scan. Invalidate stale ranges and index entries after truncation, replacement or revision changes.

### Opt in to editing a region

For example, a user viewing a remote 100 GiB file can select a small region and choose **Edit Region**. The desktop checks the user's grant. The backend rechecks the file identity, revision, boundaries and write access before issuing a separate edit handle. Only that region enters Monaco. If any check fails, keep the viewer open. Saving or discarding ends the edit session and returns to the read-only view near the same location.

1. **Read.** Jump to the midpoint and fetch a window. Pin the selected editing region, its base revision and the mapping between Monaco UTF-16 positions and source bytes. Initially allow writes only to unambiguous UTF-8 regions. Preserve untouched bytes, line endings and any byte-order mark.
2. **Edit.** Apply input immediately in Monaco. Batch ordered edits as byte ranges to remove and bytes to insert. Convert coordinates against the correct prior revision. Keep unacknowledged edits in memory. If the queue fills, pause editing and retain the region. Acknowledgment means the backend accepted the edit. The document is still dirty.
3. **Represent.** The backend keeps an ordered piece table referencing original file ranges and inserted bytes. One insertion produces three pieces covering the original prefix, the insertion and the original suffix. Reads and in-document search operate on that logical revision. Start with one editable region at a time.
4. **Save.** Wait for acknowledgments and freeze the target revision. Check identity, version and changed ranges. Stream pieces into a temporary file on the workspace machine, preserve required metadata, sync data, recheck the base, [atomically replace the destination](https://man7.org/linux/man-pages/man2/rename.2.html) where supported and [sync the parent directory](https://man7.org/linux/man-pages/man2/fsync.2.html). Only edits, control messages and outcomes need to cross SSH during editing and saving.
5. **Budget for the rewrite.** A one-byte insertion may still require work and temporary space proportional to the entire file on the host. Refuse overwrite if space, permissions or metadata handling are inadequate. Treat actively appended logs, hard-linked files and uncoordinated concurrent writers as read-only by default. Offer a separately authorized save on the same host. Atomic rename does not close the race between checking a version and replacing the file.
6. **Handle interruptions.** Before commit, cancellation can discard the temporary file. Once replacement starts, show a pending outcome. On disconnection, mark the result unknown. Reconcile the operation ID against any available commit record and compare the file version before retrying. Never replay blindly. Keep the edited region in desktop memory until success. Losing both processes can lose unsaved changes because there is no persistent local recovery copy.

## Remaining validation targets

Run the [first iPad device pass](ipad/README.md#first-device-pass) on a Mac and a physical iPad. Include keyboard, IME, window resizing, first-install and cross-device session recovery.

Measure first visible content, input and cancellation latency, peak memory, transferred bytes, temporary storage and preservation of untouched bytes. Cover a flat million-entry directory, a deep tree, a million-file repository, a single enormous line, sparse and dense large files, slow links and disconnects during save.

Test status on a host without Git. Cover ordinary saves, atomic index replacement, staged changes followed by edits, commits with unchanged symbolic HEAD, linked worktrees, missing watch events and queue overflow. Use a simulated clock to check burst timing, continuous writes, manual refresh during a pending delay and cancellation on detach. Check that rewriting a visible file reuses the index and that a stalled worker or malformed repository cannot interrupt terminal input.

Compare a wide, quiet directory with a small directory containing one rapidly growing log. Check that the busy watch is released, an unrelated quiet view remains live and manual refresh works with no watches available. Exercise descriptor, watch and instance limits independently. Check that refresh preserves unsaved changes and that a conflicting external edit is detected before save.

Test a running shell and full-screen application across reconnects just before and after the selected deadline. Check output floods, lost input acknowledgments, logout policy and upgrades with live sessions. Include 32-bit hosts with files larger than 4 GiB and both MIPS byte orders.

Check process confinement, WebView storage separation and grants on each platform.
