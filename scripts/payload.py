#!/usr/bin/env python3
"""Build or verify the common Linux faird payload before building the desktops."""
import argparse
from hashlib import sha256
import json
import lzma
import os
from pathlib import Path
import platform
import re
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PAYLOAD = ROOT / "out/payload"
ARCHIVE = "faird-linux.xz"
MANIFEST = "manifest.json"

# Keep related executables together in the shared LZMA dictionary. The tuple
# records GOARCH, ELF class, byte order and e_machine, independently of the host.
TARGETS = {
    "amd64":    ("amd64",    2, 1, 62),
    "arm64":    ("arm64",    2, 1, 183),
    "x86":      ("386",      1, 1, 3),
    "arm6":     ("arm",      1, 1, 40),
    "mips":     ("mips",     1, 2, 8),
    "mipsle":   ("mipsle",   1, 1, 8),
    "mips64le": ("mips64le", 2, 1, 8),
    "loong64":  ("loong64",  2, 1, 258),
}


def version():
    value = os.environ.get("FAIREDIT_VERSION")
    if not value:
        value = subprocess.check_output(["sh", "scripts/current-tree-version.sh"], cwd=ROOT, text=True).strip()
    if not re.fullmatch(r"v\d{4}\.\d{2}\.\d{2}-[0-9a-f]{6}", value):
        raise ValueError("Invalid FAIREDIT_VERSION")
    return value


def check_elf(arch, data):
    _, width, endian, machine = TARGETS[arch]
    order = "<" if endian == 1 else ">"
    if data[:6] != b"\x7fELF" + bytes([width, endian]) or struct.unpack_from(order+"H", data, 18)[0] != machine:
        raise ValueError(f"Expected a Linux {arch} executable")
    offset = struct.unpack_from(order + ("Q" if width == 2 else "I"), data, 32 if width == 2 else 28)[0]
    stride, count = struct.unpack_from(order+"HH", data, 54 if width == 2 else 42)
    for i in range(count):
        kind, = struct.unpack_from(order+"I", data, offset + i*stride)
        if kind in (2, 3):  # PT_DYNAMIC or PT_INTERP
            raise ValueError(f"Unexpected dynamic dependency in Linux {arch}")


def build(directory, label):
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory.parent) as temporary:
        work = Path(temporary)
        index = []
        offset = 0
        with lzma.open(work / ARCHIVE, "wb", format=lzma.FORMAT_XZ, preset=7) as stream:
            for name, (arch, *_) in TARGETS.items():
                env = dict(os.environ, CGO_ENABLED="0", GOOS="linux", GOARCH=arch,
                           GOARM="6,softfloat", GO386="softfloat", GOAMD64="v1",
                           GOMIPS="softfloat", GOMIPS64="softfloat")
                binary = work / "faird"
                subprocess.run(["go", "build", "-mod=readonly", "-buildvcs=false", "-trimpath",
                                "-ldflags", "-s -w -X main.buildVersion=" + label,
                                "-o", binary, "."], env=env, cwd=ROOT / "faird", check=True)
                data = binary.read_bytes()
                check_elf(name, data)
                index.append(dict(arch=name, offset=offset, size=len(data), sha256=sha256(data).hexdigest()))
                print(f"Linux {name:10} {len(data):9,} bytes", flush=True)
                stream.write(data)
                offset += len(data)
        blob = (work / ARCHIVE).read_bytes()
        doc = dict(format=1, version=label, sha256=sha256(blob).hexdigest(), targets=index)
        (work / MANIFEST).write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
        for name in (ARCHIVE, MANIFEST):
            dest = directory / name
            if not dest.is_file() or (work / name).read_bytes() != dest.read_bytes():
                (work / name).replace(dest)


def verify(directory, label):
    manifest = (directory / MANIFEST).read_bytes()
    expected = os.environ.get("FAIREDIT_MANIFEST_SHA256")
    if expected and sha256(manifest).hexdigest() != expected:
        raise ValueError("The manifest does not match the shared payload job")
    doc = json.loads(manifest)
    if doc["format"] != 1 or doc["version"] != label:
        raise ValueError(f"Expected faird payload for {label}")
    if [entry["arch"] for entry in doc["targets"]] != list(TARGETS):
        raise ValueError("Incorrect set or order of Linux targets")
    blob = (directory / ARCHIVE).read_bytes()
    if len(blob) > 32 << 20 or sha256(blob).hexdigest() != doc["sha256"]:
        raise ValueError("Invalid faird archive checksum or size")
    reader = lzma.LZMADecompressor(format=lzma.FORMAT_XZ, memlimit=64 << 20)
    raw = reader.decompress(blob, max_length=(96 << 20) + 1)
    if not reader.eof or reader.unused_data or len(raw) > 96 << 20:
        raise ValueError("Invalid faird archive framing")
    images = {}
    offset = 0
    for entry in doc["targets"]:
        name, size = entry["arch"], entry["size"]
        if not 0 < size <= 16 << 20 or offset != entry["offset"]:
            raise ValueError(f"Invalid range for {name}")
        data = raw[offset:offset+size]
        if len(data) != size or sha256(data).hexdigest() != entry["sha256"]:
            raise ValueError(f"Invalid checksum for {name}")
        check_elf(name, data)
        images[name] = data
        offset += size
    if offset != len(raw):
        raise ValueError("Trailing data in faird archive")
    print(f"Verified {label} · {len(images)} Linux targets · {offset / 2**20:.2f} MiB "
          f"compressed to {len(blob) / 2**20:.2f} MiB", flush=True)
    return images


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("build", "verify"))
    parser.add_argument("--directory", type=Path, default=PAYLOAD)
    parser.add_argument("--native", type=Path, help="Extract the verified server for the Linux desktop")
    parser.add_argument("--arch", choices=("amd64", "arm64"), help="Override the desktop architecture")
    args = parser.parse_args()
    label = version()
    if args.command == "build":
        build(args.directory, label)
    images = verify(args.directory, label)
    if args.native:
        arch = args.arch or {"x86_64": "amd64", "aarch64": "arm64"}.get(platform.machine())
        if platform.system() != "Linux" or not arch:
            parser.error("--native requires x86-64 or ARM64 Linux")
        args.native.write_bytes(images[arch])
        args.native.chmod(0o755)
