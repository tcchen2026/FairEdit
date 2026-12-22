"""Exercise the actual Windows setup dialogs under Wine in a disposable profile."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from zipfile import ZipFile

from desktop import ROOT, click, key, wait_for, xdo

CLASSES = r"HKCU\Software\Classes"
CAPS = r"HKCU\Software\FairEdit\Capabilities\FileAssociations"
UNINSTALL = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\FairEdit"


def reg(action, path, *args, missing=False):
    run = subprocess.run(["wine", "reg", action, path, *args], capture_output=True,
                         text=True, timeout=10)
    assert (run.returncode != 0) == missing, (path, run.stdout, run.stderr)
    return run.stdout


def dialog(title):
    window = wait_for(lambda: xdo("search", "--onlyvisible", "--name", f"^{title}$"), title, 15)
    xdo("windowfocus", window)
    time.sleep(0.25)
    return window


def screenshot(window, name, directory):
    if directory:
        directory.mkdir(parents=True, exist_ok=True)
        subprocess.run(["import", "-window", window, directory / name], check=True, timeout=5)


def exercise(args, prefix):
    with ZipFile(args.archive) as zipfile:
        assert zipfile.namelist() == ["FairEditSetup.exe"]
        setup = zipfile.extract("FairEditSetup.exe", prefix.parent)
    subprocess.run(["wineboot", "-i"], check=True, timeout=45)
    home = next(p.parent for p in (prefix / "drive_c/users").glob("*/Desktop")
                if p.parent.name != "Public")
    for item in home.iterdir():
        if item.is_symlink():
            item.unlink()
            item.mkdir()
    folder = home / "AppData/Local/FairEdit"
    desktop = home / "Desktop/FairEdit.lnk"
    start = home / "AppData/Roaming/Microsoft/Windows/Start Menu/Programs/FairEdit.lnk"
    config = home / "AppData/Roaming/fairedit/settings.json"
    config.parent.mkdir(parents=True)
    config.write_text("{}")
    assert not folder.exists()
    reg("add", CLASSES + r"\.md", "/ve", "/d", "Other.Markdown", "/f")
    reg("add", CLASSES + r"\.md\OpenWithProgids", "/v", "Other.Markdown", "/d", "", "/f")
    reg("add", r"HKCU\Software\RegisteredApplications", "/v", "Other", "/d", "Other.App", "/f")

    process = subprocess.Popen(["wine", setup])
    main = dialog("FairEdit Setup")
    screenshot(main, "windows-setup.png", args.screenshots)
    key("alt+t")
    types = dialog("FairEdit File Types")
    screenshot(types, "windows-file-types.png", args.screenshots)
    key("alt+n")
    config_file = json.loads((ROOT / "src-tauri/tauri.conf.json").read_text())
    exts = sorted(ext for item in config_file["bundle"]["fileAssociations"] for ext in item["ext"])
    geometry = dict(line.split("=") for line in xdo("getwindowgeometry", "--shell", types).splitlines())
    width, height = int(geometry["WIDTH"]), int(geometry["HEIGHT"])
    rows = (len(exts) + 5) // 6
    # Convert the resource's dialog units using the actual font metrics.
    for name in ["md", "ts", "cpp", "c"]:
        row, col = divmod(exts.index(name), 6)
        click(types, round(width * (16 + col * 51) / 326),
              round(height * (36 + row * 18) / (73 + rows * 18)))
    click(types, round(width * 219 / 326), height - 32)
    wait_for(lambda: not xdo("search", "--onlyvisible", "--name", "^FairEdit File Types$"),
             "file type dialog to close")
    xdo("windowfocus", main)
    key("alt+l")
    time.sleep(0.15)
    screenshot(main, "windows-selection.png", args.screenshots)
    key("alt+i")
    assert process.wait(timeout=15) == 0
    assert desktop.is_file() and start.is_file()
    assert (folder / "LICENSE.txt").read_bytes() == (ROOT / "LICENSE").read_bytes()
    for name in ["fairedit.exe", "faird.exe", "WebView2Loader.dll", "Uninstall.exe", "THIRD_PARTY_NOTICES.txt"]:
        assert (folder / name).stat().st_size > 0
    info = reg("query", UNINSTALL)
    assert "DisplayVersion" in info and "Uninstall.exe" in info
    for kind, arg in [(r"Directory\shell", "%1"), (r"Directory\Background\shell", "%V")]:
        values = reg("query", CLASSES + "\\" + kind + r"\FairEdit", "/s")
        assert "Open with FairEdit" in values and f'\\fairedit.exe" "{arg}"' in values
    reg("query", CLASSES + r"\*\shell\FairEdit", missing=True)
    selected = reg("query", CAPS)
    assert selected.count("FairEdit.") == 4, selected
    for ext in ["md", "ts", "cpp", "c"]:
        assert f"FairEdit.{ext}" in selected
        assert r'\fairedit.exe" "%1"' in reg("query", CLASSES + rf"\FairEdit.{ext}\shell\open\command")
    assert "Other.Markdown" in reg("query", CLASSES + r"\.md", "/ve")
    print("The folder, background and four selected file commands are registered", flush=True)

    def silent(program, success=True):
        rc = subprocess.run(["wine", program, "/S"], timeout=15).returncode
        assert (rc == 0) == success, (program, rc)

    silent(setup)
    assert reg("query", CAPS) == selected
    old = folder / "faird.exe"
    old.rename(folder / "saved-faird")
    old.mkdir()
    (folder / "fairedit.exe").write_bytes(b"previous")
    silent(setup, success=False)
    assert (folder / "fairedit.exe").read_bytes() == b"previous"
    old.rmdir()
    (folder / "saved-faird").rename(old)
    silent(setup)
    assert (folder / "fairedit.exe").stat().st_size > 1024
    print("Reinstall retained the selection and refused an unexpected directory", flush=True)

    process = subprocess.Popen(["wine", setup])
    main = dialog("FairEdit Setup")
    screenshot(main, "windows-reinstall.png", args.screenshots)
    key("alt+r", "alt+f", "alt+d", "alt+l", "alt+i")
    assert process.wait(timeout=15) == 0
    assert not desktop.exists() and start.is_file()
    reg("query", CAPS, missing=True)
    reg("query", CLASSES + r"\Directory\Background\shell\FairEdit", missing=True)
    silent(setup)
    reg("query", CAPS, missing=True)
    assert not desktop.exists()

    keep = folder / "my-notes.md"
    keep.write_text("keep")
    silent(folder / "Uninstall.exe")
    wait_for(lambda: list(folder.iterdir()) == [keep], "uninstaller cleanup")
    assert keep.read_text() == "keep" and config.read_text() == "{}"
    assert not desktop.exists() and not start.exists()
    for path in [UNINSTALL, CLASSES + r"\FairEdit.md", CLASSES + r"\Directory\shell\FairEdit",
                 CLASSES + r"\Applications\fairedit.exe", r"HKCU\Software\FairEdit"]:
        reg("query", path, missing=True)
    handlers = reg("query", CLASSES + r"\.md\OpenWithProgids")
    assert "Other.Markdown" in handlers and "FairEdit.md" not in handlers
    assert "Other.Markdown" in reg("query", CLASSES + r"\.md", "/ve")
    assert "Other.App" in reg("query", r"HKCU\Software\RegisteredApplications")
    print("Deselecting all types, silent repair and uninstall preserved user data and other applications")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", type=Path, default=ROOT / "out/release/FairEdit-Windows-x64.zip")
    parser.add_argument("--screenshots", type=Path)
    parser.add_argument("--inside", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.inside:
        if args.inside.exists() or os.environ.get("WINEPREFIX") != str(args.inside):
            raise RuntimeError("The test needs a new, isolated Wine prefix.")
        try:
            exercise(args, args.inside)
        finally:
            subprocess.run(["wineserver", "-k"], timeout=10)
            subprocess.run(["wineserver", "-w"], timeout=10)
    else:
        with tempfile.TemporaryDirectory(prefix="fairedit-setup-") as home:
            env = dict(os.environ, HOME=home, WINEPREFIX=home + "/wine", WINEARCH="win64",
                       WINEDEBUG="-all", WINEDLLOVERRIDES="mscoree,mshtml=;winemenubuilder.exe=d")
            for name in ["DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY"]:
                env.pop(name, None)
            subprocess.run(["xvfb-run", "-a", "-s", "-screen 0 1300x800x24 -nolisten tcp",
                            sys.executable, "-B", __file__, *sys.argv[1:], "--inside", env["WINEPREFIX"]],
                           check=True, timeout=160, env=env)
