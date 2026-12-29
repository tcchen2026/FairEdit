"""Verify the Linux backend and its byte offsets under QEMU user emulation."""

import base64
import json
import os
from pathlib import Path
import select
import struct
import subprocess
import sys
import tempfile
import zlib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import payload

TARGETS = [
    ("amd64", []),
    ("arm64", ["qemu-aarch64"]),
    ("x86", ["qemu-i386", "-cpu", "pentium3"]),
    ("arm6", ["qemu-arm", "-cpu", "arm1176"]),
    ("mips", ["qemu-mips", "-cpu", "24Kc"]),
    ("mipsle", ["qemu-mipsel", "-cpu", "24Kc"]),
    ("mips64le", ["qemu-mips64el", "-cpu", "Loongson-2E"]),
    ("mips64le", ["qemu-mips64el", "-cpu", "Loongson-2F"]),
    ("loong64", ["qemu-loongarch64"]),
]


class Pipe:
    def __init__(self, cmd):
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
        self.seq = 0

    def read(self, length):
        data = bytearray()
        while len(data) < length:
            assert select.select([self.proc.stdout], [], [], 12)[0], "backend timed out"
            chunk = self.proc.stdout.read(length - len(data))
            assert chunk, "unexpected end of stream"
            data.extend(chunk)
        return data

    def request(self, op, **args):
        self.seq += 1
        body = json.dumps(dict(op=op, args=args, id=self.seq)).encode()
        self.proc.stdin.write(struct.pack(">I", len(body)) + body)
        while True:
            size, = struct.unpack(">I", self.read(4))
            assert size <= 16 << 20
            reply = json.loads(self.read(size))
            if reply.get("id") == 0:
                continue
            if op == "status":
                return reply
            assert reply["id"] == self.seq and "error" not in reply, reply
            return reply["data"]

    def close(self):
        self.proc.stdin.close()
        try:
            assert self.proc.wait(timeout=10) == 0
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            raise


def check(arch, emulator, folder, data, label):
    binary = folder / f"faird-{arch}"
    binary.write_bytes(data)
    binary.chmod(0o700)
    info = subprocess.check_output([*emulator, binary, "--version"], text=True, timeout=15).strip()
    assert info == "faird " + label, info
    headers = subprocess.check_output(["readelf", "-l", "-d", "-V", binary], text=True)
    assert all(key not in headers for key in ("INTERP", "NEEDED", "GLIBC_"))
    project = folder / "project"
    source = project / "test.txt"
    source.write_text("example\n")
    sample = Pipe([*emulator, binary, "--stdio", project])
    try:
        assert sample.request("list", path=".")["entries"][0]["name"] == "log.txt"
        info = sample.request("open", path=source.name)
        assert info["text"] == "example\n"
        sample.request("save", path=source.name, encoding="UTF-8", version=info["version"], text="new text\n")
        assert source.read_text() == "new text\n"
        large = sample.request("open", path="log.txt", logHint=True)
        assert large["mode"] == "viewer" and large["logHint"] and "text" not in large
        view = sample.request("read", path="log.txt", offset=1 << 40, length=4, version=large["version"])
        assert base64.b64decode(view["bytes"]) == b"tail"
        # A paused reader saw only "ta" before the final two bytes arrived.
        limit = (1 << 40) + 2
        view = sample.request("read", path="log.txt", offset=1 << 40, length=4, appendLimit=limit)
        assert base64.b64decode(view["bytes"]) == b"ta"
        hit = sample.request("findInFile", path="log.txt", offset=1 << 40, query="tail", appendLimit=limit)
        assert hit["match"] == -1
    finally:
        sample.close()
    # Invoke the worker explicitly. User-mode QEMU may not have binfmt_misc
    # registration for launching an emulator transparently from a guest.
    worker = Pipe([*emulator, binary, "--git-server", project])
    try:
        status = worker.request("status")
        assert status["head"] == "main" and status["files"]["test.txt"] == "AM", status
    finally:
        worker.close()
    result = subprocess.run(
        [*emulator, binary, "--image-worker"], check=True, capture_output=True, timeout=30,
        input=(ROOT / "src-tauri/icons/icon.png").read_bytes(),
    )
    preview = json.loads(result.stdout)
    pixels = zlib.decompress(base64.b64decode(preview["pixels"]))
    assert preview["format"] == "png" and len(pixels) == preview["width"] * preview["height"] * 4
    print(f"{arch} {' '.join(emulator) or 'native'} static ELF, local save, 1 TiB offset, Git and image workers passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        repo = root / "project"
        repo.mkdir()
        with (repo / "log.txt").open("wb") as log:
            log.write(b"INFO log entry\n" * 2048)
            log.seek(1 << 40)
            log.write(b"tail")
        (repo / "test.txt").write_text("example\n")
        config = dict(os.environ, GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1")
        subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, env=config, check=True)
        subprocess.run(["git", "add", "test.txt"], cwd=repo, env=config, check=True)
        label = payload.version()
        images = payload.verify(payload.PAYLOAD, label)
        assert {name for name, _ in TARGETS} == set(images)
        for target, command in TARGETS:
            check(target, command, root, images[target], label)
