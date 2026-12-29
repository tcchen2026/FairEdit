# FairEdit user guide

[FairEdit](README.md) opens a single file, a folder on your computer or a workspace on a Linux host. Start with [a local workspace](#open-a-workspace) or [an SSH connection](#connect-over-ssh).

[Shortcuts](#shortcuts-and-themes) · [Settings](#settings) · [Search](#search) · [Files](#files-and-directories) · [Git and terminal](#git-and-terminal) · [Build and test](#build-and-test)

The [iPad source build](ipad/README.md) opens Linux workspaces over SSH. Sign it on your Mac and install it directly on the iPad. Its keyboard controls and single-window session switching are described in the [iPad guide](ipad/README.md#input). Desktop installation and local workspace instructions below apply to Windows, macOS and Linux.

## Open a workspace

| Desktop | Installation |
| --- | --- |
| Linux x86-64 or ARM64 | Make `FairEdit-Linux-x86_64.AppImage` or `FairEdit-Linux-arm64.AppImage` executable. The desktop targets glibc 2.35 or later and uses the system GTK 3 and WebKitGTK 4.1. |
| Windows x64 or ARM64 | Extract `FairEdit-Windows-x64.zip` or `FairEdit-Windows-arm64.zip` and run `FairEditSetup.exe`. It installs in `%LOCALAPPDATA%\FairEdit` for the current user. The desktop requires the Microsoft Edge WebView2 Runtime. |
| macOS 13 or later | Open `FairEdit-macOS.dmg` and drag FairEdit to Applications. The app runs on Apple Silicon and Intel. |

The [release workflow](docs/release.md) builds all five downloads. Each includes the complete Linux SSH payload. Keep the native `fairedit` and `faird` programs together in unpacked development builds.

On Windows, **Open with FairEdit** opens a folder from its context menu or from a right-click on the folder background. Setup lets you turn this off, add the command to all files, and choose individual extensions under **File types**. Open **Settings → Apps → Default apps** to change a default. On macOS, choose FairEdit in Finder's **Open With** menu. Use **Get Info → Open with → Change All** to change the default for that type.

For a folder in Finder, select it and choose **Services → Open with FairEdit**. If the service is hidden, check **System Settings → Keyboard → Keyboard Shortcuts → Services**. A Finder selection can open up to eight items at a time. Existing workspaces and SSH windows stay separate from the selected local files. There is no Finder Sync extension or Finder background menu.

From a built checkout on Linux or macOS, run one of these commands.

```sh
./out/fairedit
./out/fairedit .
./out/fairedit path/to/file
```

With no argument the welcome screen offers **Open File**, **Open Folder**, **Connect to SSH Host** and recent items. A single-file window can edit the selected file. Open a folder to browse its contents, search, inspect Git status and history, and run a shell. Selecting another file inside the folder opens a tab. Picking a local file outside the folder opens a separate window.

Choose **File → New Window** or press **Ctrl+Shift+N** (**Cmd+Shift+N** on macOS) to open an empty local window. An SSH window offers **New Window (SSH)** and **New Window (Local)**. The SSH choice opens the same host page as **Open Another Window in SSH** in the lower-left menu. The keyboard shortcut still opens a local window. Up to 32 windows share one FairEdit desktop process per operating system account.

**Opening a folder again brings its window to the front.** An empty launcher closes after the switch. A window with a workspace stays open with its edits and terminals intact. Selecting a recent file from that folder also selects its tab. FairEdit asks about unsaved edits and running terminals only after you choose a different workspace that would replace the current one.

You can open a folder and its subfolder side by side. Single-file windows are independent. Local folders and folders on each SSH alias are separate. A disconnected SSH window keeps its folder until you close the window or change workspaces. Returning to it respects a paused connection.

On macOS, right-click the running FairEdit icon in the Dock to choose **New Window** or **Recent Folders**. The latter offers up to ten local and SSH folders. Closing the last window keeps the Dock menu available. Click the icon to reopen an empty window. **Quit** checks each window for unsaved edits and running terminals.

### Browsing tabs

Each file tab shows its state next to the close button. Hover over the marker for a description.

| Marker | File state | Eligible for replacement |
| --- | --- | --- |
| R | Viewed | Yes |
| K | Kept open | No |
| ● | Unsaved changes | No |
| W | Edited and saved in this tab | No |

FairEdit allows three **R** tabs. Opening a fourth replaces the least recently viewed one in the same slot after the new file loads. Switching files updates recency without moving tabs. **Ctrl+Tab** follows the visible order. **Go Back** can reopen a replaced file.

A separate **!** means the file changed on disk. Choose **Compare** in an editor to inspect the difference before reloading. A **?** means FairEdit could not check the file. Select the tab and choose **Retry**. Both marks leave the unsaved dot and your edits in place.

Double-click a file in Explorer or its tab, or select **Keep Open** in the tab menu, to keep it. Creating or editing a file also keeps it open. Undoing all edits restores **K** or the previous **W**. A failed save leaves the dot in place. Clearing **Keep Open** on a clean tab returns it to **R** and retires the oldest **R** if needed. A separate lock indicates a read-only file. Terminal tabs have no file marker and never participate in replacement.

Right-click a file or terminal tab for **Close Others**, **Close to the Right** and **Close All**. **Close Others** keeps the tab under the pointer, even if another tab is active. A single confirmation covers unsaved changes and running shells. Cancelling keeps the tabs open. These actions leave the bottom terminal alone. Each window supports up to 32 file tabs.

Right-click in the editor to undo, redo, cut, copy, paste, select all, find or replace. The **Edit** menu offers the same commands. Right-clicking inside a selection preserves it. Read-only editors disable changes. The large-file and hex viewers offer **Copy** and **Find**.

### Recent folders and files

The welcome screen shows up to three recent folders and three recent files. An SSH badge identifies remote entries. **File → Open Recent** or **Ctrl+R** shows the full list. Filter by file name, path or SSH host. Use the arrow keys and Enter to open an item. Hover over a row to remove it, or choose **Clear History** to forget the visible history. Neither operation deletes files.

Opening a project file restores the folder and focuses that file. A file opened on its own retains its single-file scope. Reopening an item in the current folder preserves the editor tabs and running terminal. Renames and moves update recent paths. A deleted item drops out of the list.

The desktop keeps a local `recent.json` under its application data directory. It stores paths, SSH aliases and the selection type. File contents, passwords and reconnect tickets stay out of history. Local and SSH entries have separate budgets of 16 folders and 16 files each. The local launcher lists both. It remembers up to 16 SSH destinations and shows the latest eight in the status menu. The connection dialog can filter the full list. An SSH window can list and forget items only for its own alias.

### Settings

Open **File → Settings**, click the sliders in the activity bar or press **Ctrl+,**. Each scope stores only its overrides. The first option in each selector shows the inherited value and where it came from. Choose that option to remove an override. **Reset overrides** clears the current scope after you click **Save**. Reload reads the files again and discards unsaved settings edits.

Later rows take precedence for the same key. The following paths use the default Linux configuration directory.

| Scope | File | Applies to |
| --- | --- | --- |
| User | `~/.config/fairedit/settings.json` | All windows on this client. Edit it in a local window. |
| Remote | `~/.fairedit/settings.json` on the SSH host | Workspaces for that remote account |
| Workspace, local folder | `~/.config/fairedit/workspaces/<key>/settings.json` | That folder on this client |
| Workspace, SSH folder | `~/.fairedit/workspaces/<key>/settings.json` on the SSH host | That folder for the remote account, including other clients |

Local configuration follows `XDG_CONFIG_HOME` on Linux, `%APPDATA%` on Windows and `~/Library/Application Support` on macOS. Opening a folder creates no settings files. No project configuration is loaded from the repository. A single-file window has no Workspace scope.

For `/work/a-b` the key is `work_a_b_812eaaeb`. For `/work/a_b` it is `work_a_b_a183c0b3`. Workspace files contain the original canonical path to distinguish any short hash collision. Leave `_workspace` unchanged when editing by hand. An example workspace file follows.

```json
{
  "_workspace": "/work/a-b",
  "editor.tabSize": 2,
  "editor.wordWrap": "on",
  "search.maxFileSize": 8388608
}
```

User and Remote files omit `_workspace`. The supported keys are `workbench.colorTheme`, `editor.fontSize` and `terminal.integrated.fontSize` (10–30 px), `editor.tabSize` (1–16), `editor.wordWrap` (`on` or `off`) and `search.maxFileSize` (1–33,554,432 bytes). Use a UTF-8 JSON object of at most 16 KiB. Unsupported keys or invalid values disable that layer until corrected. Settings cannot change SSH arguments, launch commands, file permissions or link handling.

### Shortcuts and themes

Press **Ctrl+Shift+P** (**Cmd+Shift+P** on macOS) or choose **View → Command Palette** to search available actions. Type words in any order or use initials. Try `git history`, `new term`, or `ursn` for **Update Remote Service Now** in a connected SSH window. Use the arrow keys to select a command, press **Enter** to run it or **Esc** to return to the previous view. **F1** also opens the palette outside terminals. Filtering happens locally. The search text never goes to a shell.

The palette also offers **Copy File Path**, **Copy Relative Path**, **Search for Hex Bytes**, **Collapse All Folders**, tab navigation, and shortcuts to copy the branch name and current commit ID from the last Git snapshot. Absolute paths belong to the workspace host. The normal text editor provides folding, bracket navigation, whitespace display and editing commands such as **Toggle Line Comment**, **Sort Lines Ascending**, **Trim Trailing Whitespace** and case conversion. Read-only views omit commands that change text.

The color theme button switches between **Graphite** (default), **Black** (black editor background) and **Mist** (light gray). In a local window the theme selection saves to User, or to Workspace if that scope already sets the theme. In an SSH window the selection previews a theme for the current window. Use Settings to persist a Remote or Workspace theme.

| Action | Shortcut |
| --- | --- |
| New window | Ctrl+Shift+N |
| Open file or folder | Ctrl+O or Ctrl+Shift+O |
| Open or filter recent items | Ctrl+R |
| Open Settings | Ctrl+, |
| Create a file in an existing directory | Ctrl+N |
| Rename or delete the focused Explorer item | F2 or Delete |
| Save or close the editor | Ctrl+S or Ctrl+W |
| Search available commands | Ctrl+Shift+P or F1 outside terminals |
| Find a file by name | Ctrl+P |
| Search the folder | Ctrl+Shift+F |
| Find in the current document | Ctrl+F |
| Toggle Markdown or image preview | Ctrl+Shift+V |
| Show Explorer or Source Control | Ctrl+Shift+E or Ctrl+Shift+G |
| Toggle sidebar or bottom terminal | Ctrl+B or Ctrl+J |
| Open another terminal tab | Ctrl+Shift+T or Ctrl+Shift+Backquote |
| Refresh Explorer, Git and the active search | F5 |
| Switch tabs | Ctrl+Tab or Ctrl+Shift+Tab |
| Navigate back or forward | Alt+Left or Alt+Right |
| Toggle word wrap for the current editor tab | Alt+Z |
| Zoom editor text in, out or reset | Ctrl++ or Ctrl+- or Ctrl+0 |

## Connect over SSH

Click **Local** in the lower-left corner. Select a host under **Recent Machines** or choose **Connect to SSH Host** and enter an OpenSSH alias such as `rpi` or `user@host`. With no history, the connection dialog opens directly.

Leave the path blank to open the SSH host page. **Connected to** confirms the SSH connection. Choose an active session, a recent folder or file for this SSH alias, or **Open Remote Folder or File**. Cancelling the picker keeps the connection ready. Supply a path in the dialog to open a folder or file directly.

Relative paths start in the remote home directory. The installation checkbox permits first-time setup at `~/.fairedit/faird`. Older managed servers update automatically. Connecting replaces an empty launcher. If a local workspace is open, the SSH connection opens beside it. The remote status button shows **SSH: host**.

In the remote picker, double-click a folder to enter it or select it and choose **Open Folder**. Double-click a regular file to open it. **Ctrl+L** focuses the path field, **Tab** completes a visible match, **Enter** goes to a path and **Alt+Up** goes to the parent. **Show hidden** includes dotfiles. Typing a dot prefix also reveals matching hidden entries. Large folders use pages. A sparse prefix may have no matches on the current page.

The picker lists recent folders and files for the current host. **Ctrl+O** and **Ctrl+Shift+O** reopen it. **Esc** closes the picker and leaves an active workspace running. If a permitted server installation has already started, it finishes independently. Browsing alone starts no terminal, Git worker or workspace daemon.

```sh
./out/fairedit --probe-ssh rpi
./out/fairedit --ssh rpi
./out/fairedit --ssh rpi '~'
./out/fairedit --ssh rpi '~/projects/demo' --install
./out/fairedit --ssh rpi '~/projects/demo/README.md'
```

- Use `--file` or `--folder` with a path to require a specific selection type. Add `--goto RELATIVE_FILE` to open a document inside a selected folder.
- First verify the host key and non-interactive login using your system OpenSSH client. FairEdit uses the system OpenSSH client in batch mode with strict host key checking. It resolves `/usr/bin/ssh` on Linux and macOS and `System32\OpenSSH\ssh.exe` on Windows. Password prompts and first-use key enrollment are outside the app. Configure ports and aliases in SSH config.
- FairEdit first checks the SSH server identification with no shell, remote command or PTY. A Windows marker stops connection setup before any remote command. FairEdit assumes other valid identifications accept Unix commands. A Windows SSH server that omits the word `Windows` can be misclassified.
- `--probe-ssh HOST` reports Windows with unknown CPU from the handshake, or uses `uname` on other hosts to report Linux, macOS or FreeBSD and the architecture. It never installs or starts `faird`. Only Linux supports remote workspaces.
- The Linux host needs a writable private home, a working `/tmp` and ordinary tools including `od` or `hexdump`, `stat`, `gzip`, `sha256sum` and `mktemp`. The desktop includes x86-64, x86, ARM64, ARMv6/v7, MIPS32 in both byte orders, MIPS64 little-endian and LoongArch64. No additional server downloads, Go, Git or root privileges are required.
- Use `--install` for first-time CLI deployment. An older managed server upgrades on the next new connection, even without `--install`. The installer checks the uploaded binary and refuses to overwrite an unmanaged file. The private directory and executable use mode `0700`. There is no listening TCP service or login policy change.
- Use the lower-left **SSH** menu or the SSH sidebar to choose **30 minutes**, **8 hours** (default) or **7 days**. This sets how long the server keeps the current session after a disconnect. The check mark shows the server-confirmed value. Reconnecting or switching devices preserves it.
- **Disconnect & Keep Session** pauses reconnection. Use **Reconnect** from the banner or the status menu. Unexpected loss starts automatic retries. Keep the window open. The timer starts when the host detects the disconnect. Each terminal keeps running and buffers its own last 2 MiB. A gap is reported if output exceeds that capacity.
- The same window keeps unsaved text and cursor state. On reconnect, FairEdit checks all unsaved files first, even with a terminal or diff in front. Check the [tab markers](#browsing-tabs) before retrying an interrupted save. FairEdit never replays uncertain saves or keystrokes. **Start New Session** creates a fresh backend if the original expires and checks the retained drafts again. **Close Remote Connection** returns to an empty local window.
- Closing a connected window ends its session. Closing a disconnected window leaves the session available until it expires. A reboot, shell exit or host policy that kills logged-out processes can stop the terminal early.

### Continue on another device

Connect to the same Linux account on the same server. **Active Sessions** appears above **Recent** on the host page and in the lower-left **SSH** menu. **Detached** sessions come first, in order of time left. For example, **Expires in 29m 58s** counts down locally. Refresh to check the latest status. Viewing the list never extends a session.

Select a row to continue with its workspace and running terminals. You can choose a **Connected** session even if you just closed the lid on your other computer. Only one device controls a session at a time. The previous window stops retrying and keeps your edits. Click **Reconnect** there to switch back.

The session list covers the Linux account across devices and SSH aliases. Anyone signed in as that account can continue its FairEdit sessions. Unsaved text, editor tabs, terminal names and port forwards stay on the device where you created them. Save a draft before switching if you need it on the other device. Selecting a session from an open workspace leaves that workspace intact and opens or focuses a separate SSH window.

![Remote Markdown preview with Git decorations and the SSH status button](docs/ssh.png)

### Versions

[`scripts/current-tree-version.sh`](scripts/current-tree-version.sh) produces labels such as `v2026.12.21-abcdef`. The date is the Git committer date in UTC. The last six characters are the first six hexadecimal digits of the commit ID. `fairedit --version` and `faird --version` print the embedded build. Set `FAIREDIT_VERSION` to this format for an archive build without Git metadata.

| Server date | New SSH connection |
| --- | --- |
| Earlier | Upgrade the managed executable atomically, then connect. |
| Same | Keep the installed server and connect silently, even when commit IDs differ. |
| Later | Keep the newer server. Show a prompt to upgrade FairEdit. |

The prompt lists both builds, can be dismissed and closes automatically after ten seconds. Hover over the SSH button to inspect the versions again. Automatic reattachment resumes the existing daemon and skips deployment and notices. The prerelease uses a single wire protocol. A server speaking a different protocol cannot be attached.

In a connected SSH window, select **Update Remote Service Now** from the Command Palette or SSH menu to check the installed binary against the one bundled with the desktop. A manual update can replace a different managed build from the same day. Matching binaries require no upload. A server with a later date is left alone. Installation uses a separate SSH connection and takes effect for new sessions. Open editors, terminals and reconnects to an existing session keep using the running daemon.

### Remote boundary

Each SSH window has a private WebView and one fixed SSH destination. Native code uses the calling window to select its workspace. All windows share the desktop process. An SSH window cannot start a local workspace or shell. Explicit uploads and downloads each require a native dialog for one local file. Git, search, image decoding and the PTY stay on the chosen host. Local code validates inbound messages, limits their size and blocks WebView navigation, port forwards you have not opened, clipboard access from terminal output and automatic link opening. A host can still lie about file contents or saves, send misleading output, exhaust its own resources or cause disconnection. This is application-level isolation. It does not sandbox every OS component. See [the trust model](ARCHITECTURE.md#keep-remote-data-away-from-local-authority).

### Forward a port

Click the **SSH** icon in the sidebar of a connected window with an open folder. The panel shows the session, your forwarded ports and the ports that programs on the host listen on.

- **L · Host → here** opens a host port on your computer. Choose one under **Found on host**, or click **+** and enter its number. FairEdit keeps the same number if it is free and otherwise uses the next one. Click the address to open it in your browser.
- **R · Here → host** shares a port of your computer with the host. Anyone signed in to the host can use it while it is open. FairEdit asks before it shares each new port.
- **Found on host** updates when you open the panel or click its refresh button. FairEdit does not check in the background.

Both directions listen on `127.0.0.1` only. Some SSH servers publish shared ports on every network interface. FairEdit detects this and closes the port. Ports close with the window or when the connection drops, and return after a reconnect. Each window can forward up to 16 ports, each over a separate SSH connection with your usual keys and settings.

If your SSH configuration for the host already contains `LocalForward`, `RemoteForward` or `DynamicForward`, FairEdit opens no ports there because OpenSSH would start those too. Connect through an alias without them.

Pages on `127.0.0.1` share cookies whatever their port, so forward only hosts you trust. If a sign-in page accepts only `localhost`, replace `127.0.0.1` with it in the browser.

### Transfer a file

Right-click a remote folder and choose **Upload File Here** to select a local file. Right-click a remote file and choose **Download File As** to choose the destination. The File menu offers upload to the workspace root and download of the current file. Save any edits before downloading. A single-file window permits downloading that file only.

Each transfer uses a native dialog, streams 256 KiB chunks and refuses to overwrite an existing entry. One transfer can run per window. The progress panel has a cancel button. Cancellation and disconnect discard an unfinished transfer. If the connection breaks during the final rename, refresh before trying again. Downloads are explicit. Opening a large remote file still uses bounded reads.

## Previews

- PNG, JPEG, GIF (first frame), BMP and supported WebP images open on a canvas. **Hex View** shows their bytes. The server decodes a bounded source in a separate process with a six-second timeout. It accepts up to 16 MiB of input and 16 megapixels on 64-bit hosts, or 4 megapixels on 32-bit hosts. The preview has at most 1,048,576 pixels with a maximum edge of 2,048. Unsupported or damaged images fall back to the normal viewer. SVG stays source text.
- Markdown source (`.md`, `.mdown`, `.markdown`, `.mdx`) wraps to the editor width by default. Other files start with wrapping off. Set `editor.wordWrap` to `on` or `off` to override both defaults. **Alt+Z** toggles wrapping for the current tab without changing the file. The large-file viewer keeps its fixed rows.
- Editable Markdown opens in source mode. Use **Preview** or **Ctrl+Shift+V** to see the current editor content, including unsaved edits. **Source** returns to the same model. The parser runs in a worker with size, complexity and time limits. Documents above 256 KiB of UTF-8 text stay in source mode.
- The renderer builds a fixed set of DOM elements. Literal HTML remains text. Links are inert. A relative raster reference can be loaded explicitly with **Show image** through the same workspace grant. External URLs and embedded web content are never fetched.

## Search

**Contents** searches saved files. The default matcher compares the query's UTF-8 bytes against raw file bytes. It folds only ASCII letters A through Z. **Aa** switches to exact matching. Non-ASCII bytes remain unchanged. An ASCII word in a legacy file can match, while a UTF-8 query for a character stored as GB18030 will usually miss. The matcher never creates a document model.

**File names** matches relative paths. **Hex** accepts hexadecimal byte pairs such as `46 61 69 72` and opens the hit in the read-only hex viewer. Both content modes skip known binary files. Use file name search to open a binary file and then Ctrl+F to search its bytes. [See the hex viewer](docs/hex.png).

`.*` enables Go regular expressions. Regex content search defaults to UTF-8. Select **Auto** to detect legacy encodings per file. Expressions run on individual lines up to about 64 KiB. An inline regular expression flag such as `(?i)` follows Go's syntax.

The search process narrows the candidate set in stages.

1. Skip `.git` at every depth, symbolic links, special files and common high-churn directories such as `node_modules`, `target` and `dist`. A worktree's `.gitignore` is a searchable text file. Global search does not apply repository ignore patterns.
2. For content, reject [known binary extensions](faird/search_filter.go) before requesting metadata. Skip files above the selected size limit before opening them. The default and maximum are both 32 MiB.
3. Check cached binary decisions against file identity, size and timestamps. A workspace retains at most 4,096 such paths. Refreshing clears the cache.
4. Check the first 16 KiB for binary signatures and NUL bytes. Literal search reuses that input and scans bounded blocks with overlap. It can match across block boundaries and very long lines.

Each edit cancels the previous search immediately. A new scan starts after 200 ms without typing. The search box waits for an input method to commit text. Press Enter to start a pending scan immediately or Escape to cancel it. Once results appear, use the arrow keys and Enter to open a match.

The first match is sent immediately. Later matches arrive in batches. Results have one entry per matching line and stop at 1,000 entries or 45 seconds. Counts show skipped and excluded files or directories. **Partial** means the scan reached a limit. Scans use at most four workers, so arrival order can vary.

## Files and directories

Right-click an Explorer row to create a file or folder, rename, move or delete. **Move** takes a path relative to the workspace root, including the new name. The destination parent must exist. Moves stay on one filesystem and never replace another item.

**Delete is permanent.** The confirmation includes the number of enclosed items. The service checks the selection again before deletion. It refuses large or slow plans, including selections over 4,096 entries or a scan over three seconds. Recursive deletion can stop after removing some items if another process changes the tree or an I/O error occurs.

**Symlink** identifies a symbolic link, including a dangling link or a loop. **Special** identifies other unavailable entries such as pipes and devices. The file tree and SSH picker classify entries without resolving the targets. Workspace reads, previews, recursive searches, watches and file operations skip or refuse link traversal. Select the actual target explicitly to work with it. A recursive delete stops at the planning stage if it contains a link, special file or Git metadata.

- Explorer fetches 256 entries at a time, sorts small directories, and shows large directories in filesystem order. It retains at most three pages per expanded directory. A stale cursor can require a refresh. At most 64 directory levels or nodes can be open at once.
- Active directories share a budget of 48 shallow watches. Generated directories and directories with heavy event traffic fall back to manual refresh. The circular arrow refreshes the tree and Git without discarding edits. The service also limits open cursors according to the process file descriptor limit.
- Opening a file examines up to 16 KiB. UTF-8 is the default. Signatures, byte order marks, control bytes, byte distribution and a statistical detector help select the view and encoding. Click the status bar encoding to reopen manually. Detection is heuristic.
- Local text up to 2 MiB and remote text up to 256 KiB can use Monaco within the 60,000-line and 16-KiB line limits. Each editable document enters the model in memory. Remote files have no local working copy. Larger inputs open read-only with a 64 KiB byte window and a small decoding overlap. Long lines split into display rows of at most 16 KiB, indicated by a continuation arrow. File contents remain unchanged. Large files use byte addresses and have no syntax highlighting or soft wrap.
- Hex View displays 16 bytes per row with hex and ASCII columns. The address field accepts hexadecimal offsets. Ctrl+Home and Ctrl+End jump to the ends of a file. In-file search runs in the backend and can resume after a four-second scan budget.
- Ordinary saves verify the original version, write a temporary sibling, preserve encoding, BOM, mode and user attributes, then replace the original. Saving mixed line endings requires confirmation. The editor protects hard links, lossy decodes and unsupported permissions or attributes. A concurrent writer can still race the final version check and rename.

### Follow a growing log

In the read-only **Large File** viewer, **Follow End** shows the latest lines and scrolls as the file grows. It starts automatically for `.log` files, `syslog`, `messages` and common numbered rotations. FairEdit also looks for repeated timestamps or severity levels near the start of the file, including syslog and JSON log prefixes. Opening a search result takes you to the match. Turn on **Follow End** yourself for other large text files. Small editable files and Hex View keep their usual behavior.

Scroll up, select text, start a search or click **Follow End** to pause. You can page through and search the bytes available when you paused while the writer keeps appending. Click **Follow End** again or press **Ctrl+End** in the paused viewer to catch up. Switching tabs or disconnecting stops background reads. Returning to a following tab or reconnecting resumes at the latest end.

FairEdit reads only the latest 64 KiB plus a small decoding overlap. If a burst exceeds the window, **Skipped** reports the gap. You can still page back through earlier data. A smaller file starts a new window, even if the file is temporarily empty. Follow End assumes all other changes are appends. If a writer replaces data without an observable decrease in size, choose **File → Reopen from Disk** for a fresh view.

## Git and terminal

A separate `faird --git-server` process reads Git data directly. The application does not invoke Git, libgit2, repository hooks or external filters to compute status. A stalled worker has a three-second deadline. Git changes normally coalesce for five seconds with a 30-second maximum delay.

Open an ordinary SHA-1 worktree at its root. The worker supports standard index versions 2–4, loose objects, common pack formats, merge stages and a subset of ignore rules. Status shows index and worktree flags. Renames can appear as delete/add pairs. Linked worktrees, alternate formats, filters, complex ignore rules and large repositories can yield incomplete results. A scan can stop at 8,192 entries, 2,000 changes or its time and byte limits. Git actions in the sidebar are read-only.

Expand **Source Control → History** to browse the current branch, including merged commits. Scroll for more or choose **Load more**. Pages contain up to 50 entries, with a limit of 1,000. Select a commit to open a read-only review with its message, author, date, push status, parents and changed files. Click the short hash to copy the full commit ID.

A single line separates unpushed commits above from pushed commits below. FairEdit checks reachability from one locally recorded remote-tracking branch on the workspace host. It uses the configured upstream with the usual remote branch layout, falling back to `origin/<branch>` when no upstream is configured. It never fetches. The comparison reflects the last local update of that ref. When the comparison is incomplete or all entries share a state, the list has no line. Hover a row or open it to see its status.

The Git worker compares symbolic links by their stored link text. A modified target alone leaves the link clean. The Source Control view marks links and shows [type changes](https://git-scm.com/docs/git-status) with `T`. The worker recognizes the repository's [`core.symlinks=false`](https://git-scm.com/docs/git-config) setting for links checked out as plain files.

### Reviewing changes

- **Uncommitted Changes** stays at the top of **History**, separate from the 1,000 commits. **All** compares HEAD with the saved working tree, **Staged** compares HEAD with the index, and **Unstaged** compares the index with the working tree. Untracked files appear as additions. Click a changed path in Source Control to jump directly to it. Use **Refresh diff** or **F5** to update the snapshot.
- A historical review compares a commit with its first parent by default. Choose another parent for a merge. The initial commit is compared with an empty tree. Missing parent objects produce an explicit error. Renames appear as a deletion and an addition.
- Choose **Unified** or **Split**, collapse files or jump by path. A single reusable review tab leaves the three browsing slots free. The header shows additions and deletions for files with known counts on the current page. Large sets are grouped into pages of 20 files. **Partial** means the changed path list may be incomplete.
- Ordinary patches include three context lines on each side of a change. **Load diff** requests larger comparisons on demand, with up to 400 rows and 80 KiB of patch text per page. Each input is limited to 2 MiB, 60,000 lines and 16 KiB per source line. Binary content, oversized inputs and lossy decodes get a summary. A complex edit may be shown as a single replacement. No filter or external diff driver runs.
- **File → Compare with Disk** compares a normal editor buffer, including unsaved edits, with the current saved file in a read-only Monaco view. After an external change, choose **Compare** beside **Reload**. Both inputs are snapshots. This action never writes a file or sends the editor buffer to the remote service.

### Terminal tabs and the bottom panel

Open a folder to start shells on that workspace's host. The terminal icon below Source Control opens a full-size tab alongside your files. Click it again to return to your last terminal. Its badge counts terminal tabs only.

- Use **Ctrl+Shift+T**, Shift-click the icon or click the terminal plus button for another shell. Double-click a terminal tab to rename it. Right-click the sidebar icon for a list of sessions.
- Keep an interactive agent in one tab while working on code in another. **Ctrl+Tab** and **Ctrl+Shift+Tab** switch between files and terminals. Hidden terminals keep running. Closing a terminal tab asks for confirmation. Typing `exit` also ends that shell.
- **Ctrl+J** shows or hides a separate bottom terminal for debugging beside the editor. Its trash button ends just that shell. Each workspace has room for five terminal tabs and one bottom terminal.
- Hold **Ctrl** (**Cmd** on macOS) and click a path in either terminal to open a file or reveal a folder. Try `src/main.ts:12:4` to jump to line 12, column 4. Relative paths start at the open workspace folder even after a shell `cd`. Absolute paths must be inside that folder. URLs, parent traversal and symbolic links cannot open outside files.
- Right-click in either terminal for **Copy** and **Paste**. Copy needs a selection or text offered by the running program. Paste needs a connected, ready shell and happens only when you choose it. The menu also opens while a program handles mouse input. That program never receives the right button.
- Copy and paste with **Ctrl+C** and **Ctrl+V** on Windows, **Cmd+C** and **Cmd+V** on macOS, or **Ctrl+Shift+C** and **Ctrl+Shift+V** on Linux. On Windows, **Ctrl+C** still interrupts the program when no terminal text is selected. **Shift+Insert** also pastes on Windows and Linux.
- Some full-screen programs, such as Claude Code over SSH, handle dragging themselves and offer the selected text to the terminal. FairEdit holds it until you copy it. Typing or clicking in the terminal discards it. Terminal output can neither change nor read your clipboard. To select in the terminal instead, hold **Shift** while you drag, or **Option** on macOS.
- Shell shortcuts such as **Ctrl+W** go to the terminal while it has focus.

![Two named terminal tabs and a separate bottom terminal in FairEdit](docs/terminals.png)

Linux and macOS use an interactive Unix shell. Windows runs `cmd.exe /d` through ConPTY and requires Windows 10 version 1809 or later. The shell has the user's normal OS permissions. Closing a connected workspace ends its terminals. SSH transport loss preserves them for the [reconnection period](#connect-over-ssh).

[Region editing for large files](ARCHITECTURE.md) remains a design target. The current large-file reader is read-only.

## Build and test

See [desktop builds and publication](docs/release.md) for the setup program, AppImage and universal DMG. The tested development host uses Linux x86-64, GTK 3, WebKitGTK 4.1, a current stable Rust toolchain, Go 1.24.4, Node.js 24, pnpm 11 and Python 3. Use the GTK 3 and WebKitGTK 4.1 development packages, `pkg-config` and a C linker to build the Rust desktop. The Go workspace service always builds with `CGO_ENABLED=0`.

```sh
pnpm install --frozen-lockfile
./build.sh --release
./out/fairedit .
# Linux AppImage and SHA-256 checksum (requires squashfs-tools)
./scripts/package.sh
```

For a development build, omit `--release`. On Debian with the native runtimes already installed, `./scripts/debian-sdk.sh` can extract missing development packages into the ignored `tmp/` directory using `apt-get download`. It does not install system packages. Set `CARGO_TARGET_DIR` to choose another build cache. On a virtual desktop with a blank WebView, try `WEBKIT_DISABLE_DMABUF_RENDERER=1 DISPLAY=:0 ./out/fairedit .`.

```sh
(cd faird && CGO_ENABLED=0 go test ./... && CGO_ENABLED=0 go vet ./...)
pnpm run test:ui
pnpm run test:navigation
python3 -B tests/workspace.py
python3 -B tests/installer.py
python3 -B tests/release.py
python3 -B tests/macos.py
python3 -B tests/ssh.py --switch .
cargo test --workspace --locked --manifest-path src-tauri/Cargo.toml
python3 -B tests/desktop.py
python3 -B tests/ports.py
python3 -B tests/cross.py
python3 -B tests/search_bench.py --shape all
```

The navigation test runs the DOM shell and Monaco in headless Chromium with a simulated Tauri bridge. Set `CHROMIUM` to override `/usr/bin/chromium` and set `SCREENSHOTS` to save example screens. No SSH host or built desktop is needed for that test. The Linux Rust transfer tests use Python 3 as an in-memory protocol peer.

The workspace and desktop tests use the built pair. Git provides reference results in tests. The desktop test runs in an isolated Xvfb session with `xauth`, `xdotool` and `dbus-run-session`. The port forwarding test also needs `bwrap` and the OpenSSH server program. It runs both ends in a private network and home directory. The optional cross-architecture test exercises the shared Linux payload with QEMU user emulators. Set `FAIREDIT_BIN` to the desktop executable from an extracted AppImage to run either desktop test against that copy. See [measurement notes](docs/measurements.md) for the stress tests and their limits.

To run the optional SSH integration tests, use a test host with an installed backend speaking the current protocol. The terminal tests use a disposable folder. The desktop test creates and removes a dedicated temporary repository and needs Git on the test host. It interrupts only the SSH process it started.

```sh
python3 -B tests/ssh.py --host rpi --overflow /tmp
python3 -B tests/ssh.py --host rpi --retention 604800 /tmp
python3 -B tests/remote_desktop.py --host rpi
# Optional real-time checks, each taking about half an hour
python3 -B tests/ssh.py --host rpi --retention 1800 --pause 1770 /tmp
python3 -B tests/ssh.py --host rpi --expire /tmp
```

## Source and notices

FairEdit’s own code and artwork are licensed under the [Apache License 2.0](LICENSE). Third-party components retain their own licenses. They include Tauri, rfd, tempfile, lzma-rust2, Monaco Editor, xterm.js, Marked, fsnotify, creack/pty, chardet and Go's x/sys, x/image and x/text packages.

The interface uses [Inter](https://github.com/rsms/inter/blob/master/LICENSE.txt). The editor and terminals use [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono/blob/master/OFL.txt). Both fonts use the SIL Open Font License 1.1. Monaco Editor includes the [Codicons icon font](notices/codicons/NOTICE) by Microsoft and contributors under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The [Git reader](faird/git.go) runs inside FairEdit’s own workspace service. It reads repository data directly. The desktop packages do not include Git or libgit2. Some build scripts and tests use a separately installed Git executable.

Desktop packages include the FairEdit license in `LICENSE.txt` and dependency notices in `THIRD_PARTY_NOTICES.txt`. The pinned Go chardet module includes its [MIT license](notices/chardet/LICENSE) and an [ICU notice](notices/chardet/icu-license.html). The build also copies the Rust library notice when available. Keep these notices with the executables when distributing a build.
