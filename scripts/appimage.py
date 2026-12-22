#!/usr/bin/env python3
"""Package the Linux desktop and the system WebKitGTK launcher."""
from hashlib import sha256
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "out"
VERSION = "20251108"
RUNTIMES = {
    "x86_64": "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
    "aarch64": "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444",
}


def build(work):
    machine = platform.machine()
    digest = RUNTIMES[machine]
    runtime = OUT / f"runtime-{machine}-{VERSION}"
    if not runtime.exists() or sha256(runtime.read_bytes()).hexdigest() != digest:
        url = f"https://github.com/AppImage/type2-runtime/releases/download/{VERSION}/runtime-{machine}"
        download = work / "runtime"
        subprocess.run(["curl", "-fsSL", "--retry", "3", "--max-time", "120", "-o", download, url], check=True)
        if sha256(download.read_bytes()).hexdigest() != digest:
            raise ValueError("Unexpected AppImage runtime checksum")
        download.replace(runtime)
    app = work / "AppDir"
    (app / "usr/bin").mkdir(parents=True)
    docs = app / "usr/share/doc/fairedit"
    docs.mkdir(parents=True)
    for binary in ("fairedit", "faird"):
        shutil.copy2(OUT / binary, app / "usr/bin")
    for source in ("AppRun", "fairedit.desktop"):
        shutil.copy2(ROOT / "packaging/linux" / source, app)
    (app / "AppRun").chmod(0o755)
    shutil.copyfile(ROOT / "src-tauri/icons/icon.png", app / "fairedit.png")
    (app / ".DirIcon").symlink_to("fairedit.png")
    shutil.copyfile(ROOT / "LICENSE", docs / "LICENSE.txt")
    shutil.copyfile(ROOT / "notices/appimage/LICENSE", docs / "APPIMAGE_LICENSE.txt")
    shutil.copy2(OUT / "THIRD_PARTY_NOTICES.txt", docs)
    for path in OUT.glob("RUST_LIBRARY_NOTICES.html"):
        shutil.copy2(path, docs)

    fs = work / "app.squashfs"
    subprocess.run(["mksquashfs", app, fs, "-noappend", "-all-root", "-comp", "zstd", "-no-progress"], check=True)
    arch = "arm64" if machine == "aarch64" else machine
    bundle = work / f"FairEdit-Linux-{arch}.AppImage"
    with bundle.open("wb") as file:
        for part in (runtime, fs):
            with part.open("rb") as src:
                shutil.copyfileobj(src, file)
    bundle.chmod(0o755)
    (OUT / "release").mkdir(exist_ok=True)
    bundle.replace(OUT / "release" / bundle.name)


if __name__ == "__main__":
    if platform.machine() not in RUNTIMES or platform.system() != "Linux":
        raise SystemExit("Build the AppImage on x86-64 or ARM64 Linux.")
    with tempfile.TemporaryDirectory(dir=OUT) as temporary:
        build(Path(temporary))
