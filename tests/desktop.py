"""Exercise the built Linux desktop inside a private X server and home directory."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get("FAIREDIT_BIN", ROOT / "out/fairedit")).resolve()


def wait_for(predicate, description, seconds=10):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError(f"Timed out waiting for {description}")


def xdo(*args):
    ret = subprocess.run(["xdotool", *args], capture_output=True, text=True, timeout=4)
    if ret.returncode and args[0] != "search":
        raise RuntimeError(ret.stderr.strip())
    return ret.stdout.strip()


def key(*keys):
    xdo("key", "--clearmodifiers", *keys)


def type_text(text):
    xdo("type", "--clearmodifiers", "--delay", "8", text)


def click(window, x, y):
    xdo("mousemove", "--window", window, str(x), str(y), "click", "1")


def right_click(window, x, y):
    xdo("mousemove", "--window", window, str(x), str(y), "click", "3")


def test(temp):
    project = temp / "project"
    project.mkdir()
    source = project / "source.ts"
    source.write_text("export const initial = 1\n")
    (project / "notes.txt").write_text("example\nunique-search-token\n")
    (project / "sample.png").write_bytes((ROOT / "docs/desktop.png").read_bytes())
    (project / "guide.md").write_text("# Preview\n\nSome **text** and a table.\n\n![Sample](sample.png)\n")
    (project / "icon.jpg").write_bytes(b"\xff\xd8\xffunique-search-token")
    (project / "large.txt").write_bytes(b"x" * 49152 + b"\nend\n")
    (project / ".git").mkdir()
    (project / ".git/hidden").write_text("unique-search-token")
    app = subprocess.Popen([str(BIN), str(project)])
    try:
        window = wait_for(
            lambda: xdo("search", "--all", "--onlyvisible", "--pid", str(app.pid), "--class", "^Fairedit$"),
            "FairEdit window",
        ).splitlines()[0]
        xdo("windowfocus", window)

        def title_starts_with(prefix):
            try:
                wait_for(lambda: xdo("getwindowname", window).startswith(prefix), prefix)
            except AssertionError as error:
                raise AssertionError(f"{error}, got {xdo('getwindowname', window)!r}") from error

        def quick_open(name):
            key("ctrl+p")
            time.sleep(0.10)
            type_text(name)
            time.sleep(0.35)
            key("Return")
            title_starts_with(name)

        def select_path(path):
            folder = path.is_dir()
            title = "Open Folder" if folder else "Open File"
            key("ctrl+shift+o" if folder else "ctrl+o")
            dialog = wait_for(
                lambda: xdo("search", "--onlyvisible", "--name", f"^{title}$"),
                title,
            ).splitlines()[0]
            xdo("windowfocus", dialog)
            time.sleep(0.15)
            key("ctrl+l")
            time.sleep(0.1)
            key("ctrl+a")
            type_text(str(path) + ("/" if folder else ""))
            time.sleep(0.4)
            if folder:
                key("Delete")  # Remove GTK's selected child-directory completion.
            key("Return")
            wait_for(lambda: not xdo("search", "--onlyvisible", "--name", f"^{title}$"), "picker close")

        def pick(path):
            select_path(path)
            title_starts_with(path.name)
            xdo("windowfocus", window)

        title_starts_with("project")
        assert xdo("getwindowname", window).endswith(" — FairEdit")
        quick_open("source.ts")
        key("ctrl+Home", *(["shift+Right"] * 6))
        right_click(window, 392, 122)
        click(window, 440, 236)  # Copy the selected keyword.
        right_click(window, 383, 144)
        click(window, 440, 284)  # Paste on the empty second line.
        time.sleep(0.2)
        key("ctrl+s")
        wait_for(lambda: source.read_text() == "export const initial = 1\nexport", "menu paste into editor")
        key("ctrl+End", "shift+Home")
        type_text("replacement")
        key("ctrl+s")
        wait_for(lambda: source.read_text() == "export const initial = 1\nreplacement",
                 "first character of a backwards selection replacement")
        key("ctrl+z")
        key("ctrl+z")
        key("ctrl+End")
        type_text("// saved from the desktop")
        key("ctrl+s")
        wait_for(lambda: source.read_text() == "export const initial = 1\n// saved from the desktop", "editor save")
        print("Editor context menu copy, system paste and undo passed")

        key("ctrl+n")
        time.sleep(0.15)
        type_text("created.txt")
        key("Return")
        title_starts_with("created.txt")
        type_text("in memory")

        def windows():
            # GTK tooltips share the process and class. Hovering over Close
            # can leave one visible after its workspace has already closed.
            ids = xdo("search", "--all", "--onlyvisible", "--pid", str(app.pid),
                      "--class", "^Fairedit$").splitlines()
            result = set()
            for child in ids:
                try:
                    if xdo("getwindowname", child).endswith("FairEdit"):
                        result.add(child)
                except RuntimeError as error:
                    if "BadWindow" not in str(error):
                        raise
            return result

        def second_window():
            return next(iter(windows() - {window}), None)

        key("ctrl+shift+n")
        blank = wait_for(second_window, "new window in the original process")
        assert xdo("getwindowname", blank) == "FairEdit"
        xdo("windowfocus", blank)
        key("ctrl+r")
        time.sleep(.2)
        key("Return")
        wait_for(lambda: windows() == {window}, "reuse the recent folder and close the launcher")
        title_starts_with("created.txt")
        xdo("windowfocus", window)

        # A dirty window must get the picker before any close confirmation.
        # Reopening the same folder (including an alias) leaves the tab alone.
        alias = temp / "alias"
        alias.symlink_to(project, target_is_directory=True)
        select_path(alias)
        time.sleep(.25)
        title_starts_with("created.txt")
        xdo("windowfocus", window)
        key("ctrl+shift+n")
        blank = wait_for(second_window, "another new window")
        xdo("windowfocus", blank)
        key("ctrl+r")
        time.sleep(.2)
        type_text("source.ts")
        key("Return")
        wait_for(lambda: windows() == {window}, "reuse a recent file's folder")
        title_starts_with("source.ts")
        xdo("windowfocus", window)
        quick_open("created.txt")

        child = project / "child"
        child.mkdir()
        subprocess.run([str(BIN), str(child)], timeout=12, check=True)
        second = wait_for(second_window, "independent child folder")
        wait_for(lambda: xdo("getwindowname", second).startswith("child"), "child folder title")
        subprocess.run([str(BIN), str(project)], timeout=12, check=True)
        assert windows() == {window, second}
        xdo("windowfocus", window)
        select_path(child)
        time.sleep(.25)
        assert windows() == {window, second}
        title_starts_with("created.txt")
        assert xdo("getwindowname", second).startswith("child")
        click(second, 1329, 18)
        wait_for(lambda: windows() == {window}, "close only the child window")
        xdo("windowfocus", window)
        select_path(child)
        time.sleep(.3)
        key("Escape")
        time.sleep(.15)
        title_starts_with("created.txt")
        print("Folder reuse, symlink, recent file routing and cancelled replacement kept the dirty tab")

        subprocess.run([str(BIN), "notes.txt"], cwd=project, timeout=12, check=True)
        second = wait_for(second_window, "forwarded launch in the original process")
        wait_for(lambda: xdo("getwindowname", second).startswith("notes.txt"), "relative launch path")
        click(second, 1329, 18)
        wait_for(lambda: windows() == {window}, "close the second workspace")
        assert not (project / "created.txt").read_text()
        xdo("windowfocus", window)
        print("New Window and a relative command-line path opened in the original process")

        key("F5")
        key("ctrl+w")
        time.sleep(0.2)
        key("Escape")
        time.sleep(0.1)
        key("ctrl+s")
        wait_for(lambda: (project / "created.txt").read_text() == "in memory", "dirty tab preservation")
        print("Quick open, create, edit, refresh, cancel discard and save passed")

        key("ctrl+shift+f")
        type_text("UNIQUE-SEARCH-token")
        time.sleep(0.45)
        key("Return")
        title_starts_with("notes.txt")
        def preview(name, active):
            wait_for(lambda: xdo("getwindowname", window).startswith(
                name + (" — Preview —" if active else " — project")), "preview switch")

        quick_open("guide.md")
        key("ctrl+End")
        type_text("Unsaved preview content")
        key("ctrl+shift+v")
        preview("guide.md", True)
        time.sleep(0.6)
        preview("guide.md", True)
        assert "Unsaved" not in (project / "guide.md").read_text()
        key("ctrl+shift+v")
        preview("guide.md", False)
        key("ctrl+s")
        wait_for(lambda: (project / "guide.md").read_text().endswith("preview content"), "source after preview")
        quick_open("sample.png")
        preview("sample.png", True)
        time.sleep(1)
        preview("sample.png", True)
        key("ctrl+shift+v")
        preview("sample.png", False)
        quick_open("icon.jpg")
        preview("icon.jpg", False)
        print("Markdown edit preservation, raster preview, hex toggle and malformed image fallback passed")
        key("ctrl+f")
        type_text("ff d8 ff")
        key("Return")
        quick_open("large.txt")
        key("ctrl+End")
        key("ctrl+shift+g")
        key("ctrl+shift+e")
        print("Content search, image, long line and sidebar navigation passed")

        key("ctrl+j")
        time.sleep(0.75)
        type_text("printf '%s' '")
        right_click(window, 620, 635)
        click(window, 660, 684)  # Paste into the debug panel.
        time.sleep(0.15)
        type_text("' > clipboard.txt")
        key("Return")
        copied = project / "clipboard.txt"
        wait_for(lambda: copied.exists() and copied.read_text() == "export", "menu paste into terminal")
        print("Terminal context menu paste passed")
        type_text("printf '\\033[?1000h'; cat > tracked.txt")
        key("Return")
        time.sleep(0.2)
        right_click(window, 620, 635)
        click(window, 660, 684)  # The program must see the paste and no mouse report.
        time.sleep(0.15)
        key("Return", "ctrl+d")
        tracked = project / "tracked.txt"
        wait_for(lambda: tracked.exists() and tracked.read_text() == "export\n", "menu paste while tracking the mouse")
        type_text("printf '\\033[?1000l'")
        key("Return")
        print("Terminal context menu stayed private from a program tracking the mouse")
        type_text("printf '\\033]52;c;b2ZmZXJlZA==\\007'; cat > offered.txt")
        key("Return")
        time.sleep(0.2)
        # Ctrl+Insert raises the same copy event as Cmd+C on macOS.
        for chord in ("ctrl+shift+v", "ctrl+Insert", "ctrl+shift+v"):
            key(chord)
            time.sleep(0.15)
        key("Return", "ctrl+d")
        offered = project / "offered.txt"
        wait_for(lambda: offered.exists() and offered.read_text() == "exportoffered\n", "offered text to wait for a copy")
        print("Text offered by a terminal program reached the clipboard only after a copy shortcut")
        type_text("value=connected")
        key("Return")
        key("ctrl+j")
        time.sleep(0.1)
        key("ctrl+j")
        time.sleep(0.1)
        type_text('printf "%s" "$value-$TERM_PROGRAM" > terminal.txt')
        key("Return")
        state = project / "terminal.txt"
        wait_for(lambda: state.exists() and state.read_text() == "connected-FairEdit", "persistent terminal state")
        click(window, 22, 203)
        title_starts_with("Terminal 1")
        time.sleep(.45)
        type_text('value=one; printf "%s" "$value" > one.txt')
        key("Return")
        wait_for(lambda: (project / "one.txt").exists(), "first tab to accept input")
        key("ctrl+shift+t")
        title_starts_with("Terminal 2")
        time.sleep(.45)
        type_text('value=two; printf "%s" "$value" > two.txt')
        key("Return")
        wait_for(lambda: (project / "two.txt").exists(), "second tab to accept input")
        key("ctrl+shift+Tab")
        title_starts_with("Terminal 1")
        type_text('printf "%s" "$value" > one.after')
        key("Return")
        wait_for(lambda: (project / "one.after").exists(), "hidden shell to accept input")
        assert (project / "one.after").read_text() == "one"
        assert (project / "two.txt").read_text() == "two"
        type_text("exit")
        key("Return")
        title_starts_with("Terminal 2")
        type_text("exit")
        key("Return")
        title_starts_with("large.txt")
        click(window, 640, 743)
        type_text('printf "%s" "$value" > bottom.after')
        key("Return")
        wait_for(lambda: (project / "bottom.after").exists(), "debug panel to accept input")
        assert (project / "bottom.after").read_text() == "connected"
        print("Two terminal tabs and the independent bottom panel retained separate shell variables")
        type_text("exit")
        key("Return")
        time.sleep(0.35)
        pick(source)
        other = temp / "second"
        other.mkdir()
        (other / "fresh.txt").write_text("new workspace")
        pick(other)
        quick_open("fresh.txt")
        print("Native file and folder selection and workspace replacement passed")
        click(window, 1329, 18)
        assert app.wait(timeout=5) == 0
        print("PTY state survived hide and show, and the desktop exited cleanly")
    finally:
        if app.poll() is None:
            app.terminate()
            app.wait(timeout=5)


def launch():
    with tempfile.TemporaryDirectory() as directory:
        env = dict(os.environ, HOME=directory, SHELL="/bin/sh", XDG_RUNTIME_DIR=directory, LC_ALL="C.UTF-8",
                   XDG_DATA_HOME=directory + "/data", XDG_CACHE_HOME=directory + "/cache",
                   XDG_CONFIG_HOME=directory + "/config", WEBKIT_DISABLE_DMABUF_RENDERER="1",
                   GDK_BACKEND="x11", GDK_SCALE="1", GDK_DPI_SCALE="1", NO_AT_BRIDGE="1")
        for name in ("DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "WAYLAND_DISPLAY"):
            env.pop(name, None)
        subprocess.run([
            "xvfb-run", "-a", "-s", "-screen 0 1600x960x24 -nolisten tcp",
            "dbus-run-session", "--", sys.executable, "-B", str(Path(__file__).resolve()),
            "--inside", directory
        ], env=env, check=True, timeout=70)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--inside":
        test(Path(sys.argv[2]))
    else:
        launch()
