"""Black-box tests of faird's stream protocol. All files live in a temporary directory."""
import argparse
import base64
import json
import os
from pathlib import Path
import queue
import signal
import struct
import subprocess
import tempfile
import threading
import time

BIN = Path(__file__).resolve().parents[1] / "out/faird"


class Client:
    def __init__(self, directory, path="/usr/bin:/bin"):
        self.proc = subprocess.Popen(
            [str(BIN), "--stdio", str(directory)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            env=dict(os.environ, HOME=str(directory), SHELL="/bin/sh", PATH=path),
        )
        self.responses = queue.Queue()
        self.events = queue.Queue()
        self.seq = 0
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        stream = self.proc.stdout
        while header := stream.read(4):
            length, = struct.unpack(">I", header)
            assert 0 < length <= 16777216
            message = json.loads(stream.read(length))
            if message["id"] == 0:
                self.events.put(message)
            else:
                self.responses.put(message)

    def send(self, op, **args):
        self.seq += 1
        msg = json.dumps(dict(id=self.seq, op=op, args=args)).encode()
        self.proc.stdin.write(struct.pack(">I", len(msg)) + msg)
        self.proc.stdin.flush()
        return self.seq

    def request(self, op, **args):
        seq = self.send(op, **args)
        reply = self.responses.get(timeout=6)
        assert reply["id"] == seq and "error" not in reply, reply
        return reply.get("data")

    def event(self, kind, timeout=4):
        deadline = time.monotonic() + timeout
        while True:
            message = self.events.get(timeout=max(0, deadline - time.monotonic()))
            if message["event"] == kind:
                return message.get("data")

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=4)
        assert self.proc.returncode == 0


def check(directory, width):
    folder = directory / "wide"
    folder.mkdir()
    for i in range(width):
        (folder / str(i)).touch()
    (directory / "example.txt").write_bytes(b"one\nFind this line\n")
    (directory / "events").mkdir()
    (directory / "node_modules").mkdir()
    c = Client(directory)
    try:
        assert c.request("info")["root"] == str(directory)
        t = time.monotonic()
        result = c.request("list", path="wide")
        elapsed = time.monotonic() - t
        assert len(result["entries"]) == 256 and result["cursor"]
        print(f"{width:,} files, first 256 entries via stdio in {elapsed * 1000:.2f} ms")

        assert c.request("watch", paths=[".", "events", "node_modules"]) == ["node_modules"]
        (directory / "new.txt").write_bytes(b"two\n")
        assert "." in c.event("directories")
        c.request("search", token="first", kind="name", query="does-not-exist")
        c.request("cancelSearch")
        c.request("search", token="second", kind="text", query="find this")
        hits = []
        while True:
            batch = c.event("search", timeout=30)
            if batch["token"] != "second":
                continue
            hits.extend(batch["items"])
            if batch["done"]:
                break
        assert len(hits) == 1 and hits[0]["line"] == 2 and hits[0]["path"] == "example.txt", hits
        print("Search, cancellation, watcher exclusions and change events passed")

        for i in range(1200):
            (directory / "events" / str(i)).touch()
        paused = False
        for _ in range(4):
            if c.event("directories").get("events"):
                paused = True
                break
        assert paused
        assert c.request("list", path="events")["entries"]
        (directory / "new.txt").write_text("still live")
        assert "." in c.event("directories")
        print("Busy directory paused, manual paging and quiet watcher remained available")

        term = c.request("termStart", rows=21, cols=80)["id"]
        c.request("termResize", terminal=term, rows=25, cols=96)
        c.request("termInput", terminal=term, text="printf 'test-%s\\n' ok; stty size\n")
        received = b""
        while b"25 96" not in received:
            b = c.event("terminal")
            c.request("termAck", terminal=term)
            received += base64.b64decode(b["chunk"])
        assert b"test-ok" in received
        c.request("termClose", terminal=term)
        assert c.event("termExit")["id"] == term
        print("PTY shell input, output credit, resize and exit passed")
    finally:
        c.close()


def check_git(directory):
    env = dict(os.environ, HOME=str(directory), GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null")
    def git(*args):
        subprocess.run(["git", *args], cwd=directory, env=env, check=True, timeout=10)

    git("init", "-q", "-b", "main")
    text = directory / "note.txt"
    text.write_text("initial\n")
    # The test harness uses Git to prepare the worktree. The child has no
    # executable search path and must produce status independently.
    c = Client(directory, path="/nonexistent")
    try:
        assert c.request("git")["files"] == {"note.txt": "??"}
        git("add", "note.txt")
        c.event("gitDirty")
        text.write_text("edited\n")
        assert c.request("git")["files"] == {"note.txt": "AM"}
        assert c.request("open", path="note.txt")["text"] == "edited\n"
        print("Separate Git worker and index-change notification passed")
        check_stalled_worker(c)
    finally:
        c.close()


def check_stalled_worker(c):
    # Only stop a direct child of this test's workspace and only after
    # verifying that it is the Git worker. It will be reaped by faird.
    tasks = Path(f"/proc/{c.proc.pid}/task")
    children = set()
    for path in tasks.glob("*/children"):
        try:
            children.update(int(pid) for pid in path.read_text().split())
        except FileNotFoundError:
            pass
    assert len(children) == 1, children
    worker = children.pop()
    cmd = Path(f"/proc/{worker}/cmdline").read_bytes().split(b"\0")
    assert cmd[:2] == [os.fsencode(BIN), b"--git-server"], cmd
    terminal = c.request("termStart", rows=24, cols=80)["id"]
    os.kill(worker, signal.SIGSTOP)
    started = time.monotonic()
    blocked = c.send("git")
    assert c.request("open", path="note.txt")["text"] == "edited\n"
    c.request("termInput", terminal=terminal, text="printf 'still-%s\\n' responsive\n")
    received = b""
    while b"still-responsive" not in received:
        chunk = c.event("terminal", timeout=2)
        c.request("termAck", terminal=terminal)
        received += base64.b64decode(chunk["chunk"])
    elapsed = time.monotonic() - started
    assert elapsed < 2, elapsed
    reply = c.responses.get(timeout=5)
    assert reply["id"] == blocked and "unavailable" in reply["error"], reply
    c.request("termClose", terminal=terminal)
    assert c.request("list", path=".")["entries"][0]["name"] == "note.txt"
    print(f"File open and PTY round trip in {elapsed * 1000:.1f} ms while Git was stopped")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--width", type=int, default=4096)
    options = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        check(Path(temp), options.width)
    with tempfile.TemporaryDirectory() as temp:
        check_git(Path(temp))
