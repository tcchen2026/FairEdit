"""End-to-end SSH test using a disposable Linux workspace and a private X server.

Run with an existing OpenSSH alias and the matching faird already installed.
Only the SSH child belonging to the private test window is interrupted.
"""
import argparse
import base64
import contextlib
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import zlib

from desktop import BIN, ROOT, click, key, type_text, wait_for, xdo
from ssh import Connection, SSH


@contextlib.contextmanager
def workspace(host):
    target = SSH + ["--", host]
    bridge = target + ['exec "$HOME/.fairedit/faird" --bridge']
    directory = subprocess.check_output(
        target + ["mktemp -d /tmp/fairedit-ui.XXXXXXXXXX"], text=True, timeout=15
    ).strip()
    assert re.fullmatch(r"/tmp/fairedit-ui\.[a-zA-Z0-9]{10}", directory)
    try:
        setup = f"""
set -eu
cd {directory}
printf 'Retain this document\\n' > edit.txt
printf '# Sample\\n\\n**Markdown** rendered on demand.\\n' > README.md
printf 'A unique search marker\\n' > find.txt
printf 'Remote file grant\\n' > 'file with spaces.txt'
truncate -s 1073741824 giant.log
printf 'last' >> giant.log
mkdir gallery
cat > gallery/sample.png
git init -q -b main
git -c core.hooksPath=/dev/null add edit.txt README.md
"""
        subprocess.run(target + [setup], input=(ROOT / "docs/desktop.png").read_bytes(), check=True, timeout=30)
        yield directory, bridge
    finally:
        # The only deletion target is the temporary directory created above.
        subprocess.run(target + [f"rm -rf -- {shlex.quote(directory)}"], check=True, timeout=15)


@contextlib.contextmanager
def attached(bridge, path):
    c = Connection(bridge)
    try:
        info = c.call("attach", protocol=1, path=path)
        assert info["retention"] == 28800
        try:
            yield c, info
        finally:
            c.call("endSession")
    finally:
        c.drop()


def check_protocol(bridge, path):
    with attached(bridge, path) as (c, info):
        assert info["root"] == path
        names = {item["name"] for item in c.call("list", path=".")["entries"]}
        assert ".git" not in names and {"README.md", "edit.txt", "gallery", "giant.log"} <= names
        assert c.call("git")["files"]["edit.txt"] == "A "
        doc = c.call("open", path="giant.log")
        assert doc["mode"] in ("viewer", "hex") and doc["readonly"] and "text" not in doc
        data = c.call("read", path="giant.log", offset=1 << 30, length=4, version=doc["version"])
        assert base64.b64decode(data["bytes"]) == b"last"
        c.call("search", token="a", query="UNIQUE SEARCH marker")
        hits = []
        while True:
            batch = c.event("search")
            hits.extend(batch["items"])
            if batch["done"]:
                break
        assert [v["path"] for v in hits] == ["find.txt"]
        pic = c.call("open", path="gallery/sample.png")
        assert pic["image"] == "png" and "text" not in pic
        preview = c.call("previewImage", path="gallery/sample.png", version=pic["version"])
        size = preview["width"] * preview["height"]
        assert 0 < size <= 1 << 20 and preview["format"] == "png"
        unpacker = zlib.decompressobj()
        result = unpacker.decompress(base64.b64decode(preview["pixels"], validate=True), size * 4 + 1)
        assert len(result) == size * 4 and unpacker.eof
        print("Remote listing, Git, ASCII byte search, a 1 GiB seek and image preview passed", flush=True)
    with attached(bridge, path + "/file with spaces.txt") as (c, info):
        assert info["only"] == "file with spaces.txt"
        assert c.call("open", path=info["only"])["text"] == "Remote file grant\n"
        for op, args in [("list", dict(path=".")), ("open", dict(path="README.md")),
                         ("termStart", {}), ("previewImage", dict(path="gallery/sample.png"))]:
            try:
                c.call(op, **args)
            except RuntimeError:
                continue
            raise AssertionError(f"Single file granted access to {op}")
        print("Remote single-file grant and workspace path with spaces passed", flush=True)


def ssh_pid(pid, exclude=None):
    for path in Path(f"/proc/{pid}/task").glob("*/children"):
        try:
            for child in path.read_text().split():
                cmd = Path(f"/proc/{child}/cmdline").read_bytes().split(b"\x00")
                if (int(child) != exclude and cmd[0] == b"/usr/bin/ssh"
                        and cmd[-2] == b'exec "$HOME/.fairedit/faird" --bridge'):
                    return int(child)
        except FileNotFoundError:
            pass
    return None


def test_app(host, path, bridge, temp):
    local = temp / "edit.txt"
    local.write_text("Local document")
    app = subprocess.Popen([str(BIN), "--ssh", host, path], cwd=temp)
    try:
        window = wait_for(lambda: xdo("search", "--all", "--onlyvisible", "--pid", str(app.pid),
                                       "--class", "^Fairedit$"), "SSH window").splitlines()[-1]
        xdo("windowfocus", window)
        title = lambda: xdo("getwindowname", window)
        wait_for(lambda: " [SSH: " + host + "]" in title(), "remote workspace", 25)

        def quick(name):
            key("ctrl+p")
            time.sleep(.15)
            type_text(name)
            time.sleep(.65)
            key("Return")
            wait_for(lambda: title().startswith(name), name)

        quick("README.md")
        key("ctrl+shift+v")
        wait_for(lambda: "Preview" in title(), "Markdown preview")
        time.sleep(.6)
        assert "Preview" in title()
        quick("sample.png")
        time.sleep(.8)
        assert "Preview" in title()
        quick("edit.txt")
        key("ctrl+End")
        type_text("Unsaved SSH text")
        time.sleep(.2)
        original = ssh_pid(app.pid)
        assert original
        subprocess.run([str(BIN), "--ssh", host, path + "/", "--goto", "README.md"], timeout=12, check=True)
        wait_for(lambda: title().startswith("README.md"), "recent file in the original SSH window")
        assert ssh_pid(app.pid) == original
        subprocess.run([str(BIN), "--ssh", host, path, "--goto", "edit.txt"], timeout=12, check=True)
        wait_for(lambda: title().startswith("edit.txt"), "dirty SSH tab")
        xdo("windowfocus", window)
        # Start a different grant, decline replacement, then verify the
        # original ticket below by resuming its three PTYs and dirty tab.
        key("ctrl+shift+o")
        wait_for(lambda: ssh_pid(app.pid, original), "disposable picker connection")
        time.sleep(.7)
        key("Down", "ctrl+Return")  # The only visible directory is gallery.
        time.sleep(.6)
        key("Escape")
        wait_for(lambda: ssh_pid(app.pid, original) is None, "discarded SSH candidate to close")
        assert title().startswith("edit.txt") and ssh_pid(app.pid) == original
        key("ctrl+j")
        time.sleep(.9)
        with attached(bridge, path) as (monitor, _):
            def content(name):
                try:
                    return monitor.call("open", path=name)["text"].strip()
                except RuntimeError:
                    return ""

            type_text('value=retained; echo $$ > before.pid')
            key("Return")
            old_pid = wait_for(lambda: content("before.pid"), "shell PID")
            assert old_pid.isdecimal()
            # Keep the debug shell open while running two independent editor
            # terminals. All three should resume without replaying any input.
            click(window, 22, 203)
            wait_for(lambda: "Terminal 1" in title(), "sidebar terminal")
            time.sleep(.45)
            type_text('value=agent1; echo $$ > first.pid')
            key("Return")
            first = wait_for(lambda: content("first.pid"), "first terminal PID")
            key("ctrl+shift+t")
            wait_for(lambda: "Terminal 2" in title(), "second terminal tab")
            time.sleep(.45)
            type_text('value=agent2; echo $$ > second.pid')
            key("Return")
            second = wait_for(lambda: content("second.pid"), "second terminal PID")
            assert len({old_pid, first, second}) == 3
            old_ssh = wait_for(lambda: ssh_pid(app.pid), "OpenSSH child")
            assert content("edit.txt") == "Retain this document"
            os.kill(old_ssh, signal.SIGTERM)
            wait_for(lambda: ssh_pid(app.pid) not in (None, old_ssh), "new OpenSSH child", 12)
            time.sleep(1.1)
            type_text('echo $$ "$value" > second.after')
            key("Return")
            wait_for(lambda: content("second.after") == second + " agent2", "active terminal resume")
            type_text("exit")
            key("Return")
            wait_for(lambda: "Terminal 1" in title(), "return to hidden terminal")
            type_text('echo $$ "$value" > first.after')
            key("Return")
            wait_for(lambda: content("first.after") == first + " agent1", "hidden terminal resume")
            type_text("exit")
            key("Return")
            wait_for(lambda: "edit.txt" in title(), "return to dirty file")
            click(window, 640, 743)
            type_text('echo $$ "$value" > after.pid')
            key("Return")
            wait_for(lambda: content("after.pid") == old_pid + " retained", "same shell and variable")
            key("ctrl+j")
            time.sleep(.2)
            key("ctrl+s")
            wait_for(lambda: content("edit.txt").endswith("Unsaved SSH text"), "save after reconnect")
            assert local.read_text() == "Local document"
            assert monitor.call("git")["files"]["edit.txt"] == "AM"
            print("SSH recovered the dirty file, debug panel and two terminal tabs with distinct PIDs", flush=True)
        key("ctrl+j")
        time.sleep(.25)
        type_text("exit")
        key("Return")
        time.sleep(.55)
        click(window, 1329, 18)
        assert app.wait(timeout=6) == 0
    finally:
        if app.poll() is None:
            app.terminate()
            app.wait(timeout=5)


def test_host_page(host, temp):
    # No path means a host connection without a workspace. Opening a recent
    # folder reuses that SSH child. The local window stays in the same process.
    local = subprocess.Popen([str(BIN), str(temp)], cwd=temp)
    try:
        def named(prefix):
            ids = xdo("search", "--all", "--onlyvisible", "--pid", str(local.pid), "--class", "^Fairedit$")
            return next((w for w in ids.splitlines() if xdo("getwindowname", w).startswith(prefix)), None)

        first = wait_for(lambda: named(temp.name), "local window")
        subprocess.run([str(BIN), "--ssh", host], cwd=temp, timeout=12, check=True)
        remote = wait_for(lambda: named("Connected to " + host), "connected SSH page", 25)
        transport = ssh_pid(local.pid)
        assert transport and remote != first
        xdo("windowfocus", remote)
        key("ctrl+o")
        time.sleep(.6)
        key("Escape")
        time.sleep(.2)
        assert ssh_pid(local.pid) == transport
        key("ctrl+r")
        time.sleep(.25)
        key("Return")
        wait_for(lambda: "[SSH: " + host + "]" in xdo("getwindowname", remote), "recent SSH folder")
        assert ssh_pid(local.pid) == transport
        click(remote, 23, 838)
        time.sleep(.2)
        key("Down", "Down", "Down", "Return")  # Open Another Window in SSH.
        launcher = wait_for(lambda: named("Connected to " + host), "another SSH host page", 25)
        xdo("windowfocus", launcher)
        key("ctrl+r")
        time.sleep(.25)
        key("Return")
        wait_for(lambda: set(xdo("search", "--onlyvisible", "--class", "^Fairedit$").splitlines())
                 == {first, remote}, "duplicate SSH launcher to close")
        assert ssh_pid(local.pid) == transport
        click(remote, 1329, 18)
        wait_for(lambda: ssh_pid(local.pid) is None, "SSH child cleanup")
        assert named(temp.name) == first
        click(first, 1329, 18)
        assert local.wait(timeout=6) == 0
        print("SSH home, cancelled browsing and recent folder shared one bridge beside a local window")
    finally:
        if local.poll() is None:
            local.terminate()
            local.wait(timeout=5)


def test_status_button(host, path, bridge, temp):
    # This test runs on its own X server. Check that each transition actually
    # replaces the previous window, including a return to an empty local grant.
    def window_with_title(predicate):
        windows = xdo("search", "--onlyvisible", "--class", "^Fairedit$").splitlines()
        try:
            visible = [(w, xdo("getwindowname", w)) for w in windows]
        except RuntimeError as exc:
            # The old window can disappear between querying the tree and its title.
            if "BadWindow" in str(exc):
                return None
            raise
        main = [(w, name) for w, name in visible if "FairEdit" in name]
        if len(main) == 1 and predicate(main[0][1]):
            return main[0][0]
        return None

    def press_menu(window, *keys):
        xdo("windowfocus", window)
        click(window, 23, 838)
        time.sleep(.2)
        key(*keys)

    local = subprocess.Popen([str(BIN)], cwd=temp)
    try:
        first = wait_for(lambda: window_with_title(lambda name: name == "FairEdit"), "local window")
        time.sleep(.2)
        xdo("windowfocus", first)
        # This profile has a recent machine, so the first action opens the form.
        press_menu(first, "Return")
        time.sleep(.25)
        type_text(host)
        key("Tab", "ctrl+a")
        type_text(path)
        # Clear the installation checkbox. Use only the existing managed server.
        key("Tab", "space", "shift+Tab", "Return")
        remote = wait_for(lambda: window_with_title(lambda name: "[SSH: " + host + "]" in name),
                          "SSH status button connection", 25)
        pid = int(xdo("getwindowpid", remote))
        assert pid == local.pid
        first_bridge = wait_for(lambda: ssh_pid(pid), "SSH transport")
        press_menu(remote, *(["Down"] * 4), "Return")  # Keep for 30 minutes.
        time.sleep(.4)
        press_menu(remote, "Return")
        wait_for(lambda: ssh_pid(pid) is None, "explicit detach")
        listing = Connection(bridge)
        try:
            rows = listing.call("sessions", protocol=1)["sessions"]
            assert any(r["root"] == path and 1740 <= r["remaining"] <= 1800 for r in rows), (
                "Detached session missing from the SSH host page or retained for the wrong duration"
            )
        finally:
            listing.drop()
        subprocess.run([str(BIN), "--ssh", host, path + "/./", "--folder"], timeout=12, check=True)
        time.sleep(1.5)
        assert window_with_title(lambda name: "[SSH: " + host + "]" in name) == remote
        assert ssh_pid(pid) is None, "manual disconnect retried automatically"
        press_menu(remote, "Return")
        wait_for(lambda: ssh_pid(pid) not in (None, first_bridge), "manual reconnect")
        time.sleep(.85)
        press_menu(remote, "Up", "Return")
        back = wait_for(lambda: window_with_title(lambda name: name == "FairEdit"), "empty local window")
        time.sleep(.2)
        assert int(xdo("getwindowpid", back)) == pid
        xdo("windowfocus", back)
        click(back, 1329, 18)
        wait_for(lambda: not xdo("search", "--onlyvisible", "--class", "^Fairedit$"), "window shutdown")
        print("Lower-left SSH connect, manual detach and resume, and return to one empty local window passed",
              flush=True)
    finally:
        if local.poll() is None:
            local.terminate()
            local.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", required=True)
    parser.add_argument("--inside", type=Path)
    args = parser.parse_args()
    if args.inside:
        with workspace(args.host) as (path, bridge):
            check_protocol(bridge, path)
            test_app(args.host, path, bridge, args.inside)
            test_host_page(args.host, args.inside)
            test_status_button(args.host, path, bridge, args.inside)
        return
    with tempfile.TemporaryDirectory() as temp:
        env = dict(os.environ, XDG_RUNTIME_DIR=temp, XDG_DATA_HOME=temp + "/data",
                   XDG_CACHE_HOME=temp + "/cache", XDG_CONFIG_HOME=temp + "/config",
                   WEBKIT_DISABLE_DMABUF_RENDERER="1", GDK_BACKEND="x11", NO_AT_BRIDGE="1",
                   LC_ALL="C.UTF-8", GDK_SCALE="1", GDK_DPI_SCALE="1")
        for name in ("DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "WAYLAND_DISPLAY"):
            env.pop(name, None)
        subprocess.run(["xvfb-run", "-a", "-s", "-screen 0 1600x960x24 -nolisten tcp",
                        "dbus-run-session", "--", sys.executable, "-B", str(Path(__file__).resolve()),
                        "--host", args.host, "--inside", temp], env=env, check=True, timeout=120)


if __name__ == "__main__":
    main()
