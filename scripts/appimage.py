#!/usr/bin/env python3
"""Package the Linux desktop and the system WebKitGTK launcher."""
from hashlib import sha256
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "out"
VERSION = "20251108"
# Pin the official release files independently of the download and the CI cache.
RUNTIMES = {
    "x86_64": "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
    "aarch64": "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444",
}


def architecture(program):
    with program.open("rb") as file:
        header = file.read(20)
    if header[:6] == b"\x7fELF\x02\x01":
        machine = {62: "x86_64", 183: "aarch64"}.get(int.from_bytes(header[18:20], "little"))
        if machine:
            return machine
    raise ValueError(f"Expected an x86-64 or ARM64 Linux executable at {program}")


def runtime_bytes(machine, work):
    digest = RUNTIMES[machine]
    runtime = OUT / f"runtime-{machine}-{VERSION}"
    if runtime.is_file():
        cached = runtime.read_bytes()
        if sha256(cached).hexdigest() == digest:
            return cached
    url = f"https://github.com/AppImage/type2-runtime/releases/download/{VERSION}/runtime-{machine}"
    download = work / "runtime"
    subprocess.run(["curl", "-fsSL", "--retry", "3", "--max-time", "120", "-o", download, url], check=True)
    data = download.read_bytes()
    if sha256(data).hexdigest() != digest:
        raise ValueError(f"Unexpected SHA-256 for AppImage runtime-{machine} {VERSION}")
    download.replace(runtime)
    return data


def build(work):
    machine = architecture(OUT / "fairedit")
    if architecture(OUT / "faird") != machine:
        raise ValueError("Desktop and server architectures differ")
    runtime = runtime_bytes(machine, work)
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
    with bundle.open("wb") as file, fs.open("rb") as src:
        file.write(runtime)
        shutil.copyfileobj(src, file)
    with bundle.open("rb") as file:
        if sha256(file.read(len(runtime))).hexdigest() != RUNTIMES[machine] or file.read(4) != b"hsqs":
            raise ValueError(f"Invalid embedded runtime or SquashFS in {bundle.name}")
    bundle.chmod(0o755)
    (OUT / "release").mkdir(exist_ok=True)
    bundle.replace(OUT / "release" / bundle.name)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=OUT) as temporary:
        build(Path(temporary))
