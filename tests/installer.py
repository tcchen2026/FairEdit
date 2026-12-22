"""Verify per-user SSH bootstrap scripts in temporary local homes."""
import gzip
import hashlib
import shutil
import os
from pathlib import Path
import stat
import subprocess
import tempfile

SCRIPTS = Path(__file__).resolve().parents[1] / "src-tauri/src"
PROBE = (SCRIPTS / "probe.sh").read_text()
INSTALL = (SCRIPTS / "install.sh").read_text()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def run(home, args, data=b"", success=True, path=None):
    env = dict(os.environ, HOME=str(home))
    if path is not None:
        env["PATH"] = str(path)
        pinned = "PATH=/usr/bin:/bin:/usr/sbin:/sbin"
        args = [item.replace(pinned, "PATH=" + str(path)) for item in args]
        data = data.replace(pinned.encode(), b"PATH=" + os.fsencode(path))
    result = subprocess.run(["sh", *args], input=data, env=env,
                            capture_output=True, timeout=10)
    assert (result.returncode == 0) == success, result.stderr.decode()
    return result.stdout.decode().strip()


def probe(home, success=True, path=None):
    return run(home, ["-s"], PROBE.encode(), success, path)


def server(label):
    return f'#!/bin/sh\ntest "$1" = --version || exit 1\necho "faird {label}"\n'.encode()


def publish(home, data, previous="missing", success=True, expected=None, label=None, path=None):
    if label is None:
        label = data.decode().split("faird ")[1].split('"')[0]
    result = run(home, ["-c", INSTALL, "install", expected or digest(data), previous, label],
                 gzip.compress(data), success, path)
    if success:
        assert result == "FE1 installed"


def check_architectures(home):
    # Pin the test-only system search path to a private set of fixtures.
    tools = home / "bin"
    tools.mkdir()
    for name in ["sh", "id", "stat", "sha256sum"]:
        (tools / name).symlink_to(shutil.which(name))
    for machine, bits, endian, flags, expected in [
        ("x86_64", 2, 1, 0, "amd64"), ("i686", 1, 1, 0, "x86"), ("x86_64", 1, 1, 0, "x86"),
        ("aarch64", 2, 1, 0, "arm64"), ("aarch64", 1, 1, 0, "arm6"),
        ("armv6l", 1, 1, 0, "arm6"), ("armv7l", 1, 1, 0, "arm6"),
        ("mips", 1, 1, 0, "mipsle"), ("mips", 1, 2, 0, "mips"),
        ("mips64", 1, 1, 0, "mipsle"), ("mips64", 2, 1, 0, "mips64le"),
        ("mips64", 1, 1, 32, "unsupported"), ("loongarch64", 2, 1, 0, "loong64"),
        ("armv5l", 1, 1, 0, "unsupported"),
    ]:
        (tools / "uname").write_text(f'#!/bin/sh\nif test "$1" = -s; then echo Linux; else echo {machine}; fi\n')
        (tools / "od").write_text(f'#!/bin/sh\nif test "$4" = 4; then echo {bits} {endian}; else echo {flags}; fi\n')
        (tools / "od").chmod(0o755)
        (tools / "uname").chmod(0o755)
        assert probe(home, path=tools).split()[1] == expected, machine
    for system, machine, expected in [
        ("Darwin", "arm64", "Darwin"), ("FreeBSD", "amd64", "FreeBSD"),
        ("MINGW64_NT", "x86_64", "Windows"), ("OpenBSD", "amd64", "Other"),
    ]:
        (tools / "uname").write_text(f'#!/bin/sh\nif test "$1" = -s; then echo {system}; else echo {machine}; fi\n')
        assert probe(home, path=tools) == f"FEOS {expected} {machine}"
    (tools / "uname").write_text("#!/bin/sh\nexit 17\n")
    assert run(home, ["-s"], b"OS=Windows_NT\n" + PROBE.encode(), path=tools) == "FEOS Windows unknown"
    result = run(home, ["-s", "--", "platform"], PROBE.encode(), path=None)
    assert result.startswith("FEOS Linux ")
    assert not (home / ".fairedit").exists()
    print("Kernel, userspace, MIPS ABI and byte order selection passed")


def check_busybox(home):
    if not shutil.which("busybox"):
        return
    tools = home / "tiny"
    tools.mkdir()
    for name in ["sh", "id", "stat", "sha256sum", "mkdir", "rmdir", "mktemp", "gzip", "rm", "chmod",
                 "ln", "mv", "cat", "uname", "hexdump"]:
        (tools / name).symlink_to(shutil.which("busybox"))
    first = server("v2026.12.20-111111")
    second = server("v2026.12.21-111111")
    assert probe(home, path=tools).split()[2] == "missing"
    publish(home, first, path=tools)
    publish(home, second, digest(first), path=tools)
    assert probe(home, path=tools).split()[2] == digest(second)
    assert not (home / ".fairedit/.install-lock").exists()
    print("BusyBox gzip install, update, hexdump fallback and locking passed")


def main():
    with tempfile.TemporaryDirectory() as folder:
        check_architectures(Path(folder))
        check_busybox(Path(folder))
    with tempfile.TemporaryDirectory(prefix="fairedit install ") as name:
        home = Path(name)
        folder = home / ".fairedit"
        binary = folder / "faird"
        original, replacement = server("v2026.12.20-222222"), server("v2026.12.21-111111")
        header = probe(home).split()
        assert header[0] == "FE1" and header[2] == "missing"
        publish(home, original)
        assert stat.S_IMODE(folder.stat().st_mode) == 0o700
        assert stat.S_IMODE(binary.stat().st_mode) == 0o700
        assert probe(home).split()[2:] == [digest(original), "v2026.12.20-222222"]
        publish(home, replacement, digest(original), success=False, label="v2026.12.22-abcdee")
        publish(home, replacement, success=False)
        publish(home, replacement, digest(original), success=False, expected=digest(b"other"))
        assert binary.read_bytes() == original
        with binary.open("rb") as old:
            publish(home, replacement, digest(original))
            assert old.read() == original and binary.read_bytes() == replacement
        assert probe(home).split()[2:] == [digest(replacement), "v2026.12.21-111111"]
        publish(home, original, digest(original), success=False)
        assert not list(folder.glob(".upload.*"))
        binary.write_bytes(b"custom executable")
        publish(home, replacement, digest(binary.read_bytes()), success=False)
        assert binary.read_bytes() == b"custom executable"
        binary.chmod(0o600)
        probe(home, success=False)
        binary.unlink()
        binary.symlink_to(home / "nonexistent")
        probe(home, success=False)
        publish(home, replacement, success=False)
        folder.chmod(0o755)
        probe(home, success=False)
        publish(home, replacement, success=False)
        print("Private install, digest verification, atomic update and unmanaged file preservation passed")

    with tempfile.TemporaryDirectory() as name:
        home = Path(name)
        target = home / "other"
        target.mkdir(mode=0o700)
        (home / ".fairedit").symlink_to(target)
        probe(home, success=False)
        publish(home, original, success=False)
        assert not list(target.iterdir())
        print("Symlinked installation directory refused")


if __name__ == "__main__":
    main()
