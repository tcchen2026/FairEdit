"""Exercise FairEdit's bridge over a real SSH transport or local stdio.

The remote backend must already be installed. Use a disposable workspace.
Only the SSH child belonging to this test is stopped.
"""
import argparse
import base64
import json
from pathlib import Path
import re
import select
import struct
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
SSH = [
    "ssh", "-T", "-S", "none", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
    "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
    "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes",
    "-o", "PermitLocalCommand=no", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
]


class Connection:
    def __init__(self, cmd):
        self.child = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
        self.pending = []
        self.seq = 0

    def _read(self, size):
        out = bytearray()
        while len(out) < size:
            if not select.select([self.child.stdout], [], [], 15)[0]:
                raise TimeoutError("No frame from the workspace")
            block = self.child.stdout.read(size - len(out))
            if not block:
                raise EOFError("Unexpected transport disconnect")
            out += block
        return out

    def frame(self):
        length, = struct.unpack(">I", self._read(4))
        assert 0 < length <= 16 << 20
        return json.loads(self._read(length))

    def call(self, op, **args):
        self.seq += 1
        payload = json.dumps(dict(id=self.seq, op=op, args=args)).encode()
        packet = memoryview(struct.pack(">I", len(payload)) + payload)
        while packet:
            packet = packet[self.child.stdin.write(packet):]
        while True:
            m = self.frame()
            if m["id"] == 0:
                self.pending.append(m)
                continue
            assert m["id"] == self.seq
            if "error" in m:
                raise RuntimeError(m["error"])
            return m["data"]

    def event(self, name):
        while True:
            packet = self.pending.pop(0) if self.pending else self.frame()
            if packet.get("event") == name:
                return packet["data"]

    def drop(self):
        if self.child.poll() is None:
            self.child.kill()
        self.child.wait(timeout=4)
        self.child.stdin.close()
        self.child.stdout.close()


def ticket(hello):
    assert hello["protocol"] == 1 and hello["retention"] == 28800
    assert re.fullmatch(r"v(?:\d{4}\.\d\d\.\d\d-[0-9a-f]{6}|0\.1\.0-dev)", hello["serverVersion"])
    return dict(protocol=1, sessionID=hello["sessionID"], ticket=hello["ticket"])


def collect(c, term, after, marker, expect_gap=False):
    data = bytearray()
    while marker not in data:
        event = c.event("terminal")
        assert event["id"] == term
        raw = base64.b64decode(event["chunk"], validate=True)
        end = event["sequence"]
        assert event["truncated"] == expect_gap
        if not expect_gap:
            assert end == after + len(raw)
        expect_gap = False
        after = end
        data.extend(raw)
        c.call("termAck", terminal=term)
        assert len(data) < 4 << 20
    return after, data


def switch_devices(cmd, folder):
    """Switch only the account session created by this test."""
    a, b = Connection(cmd), Connection(cmd)
    try:
        first = a.call("attach", protocol=1, path=folder, kind="folder", account=True)
        identity = first["sessionID"]

        def select(client, detached):
            listing = client.call("sessions", protocol=1)
            row, = [row for row in listing["sessions"] if row["id"] == identity]
            assert "ticket" not in row and row["terminals"] == 1 and row["root"] == first["root"]
            assert (28780 <= row["remaining"] <= 28800) if detached else row["remaining"] == 0
            return client.call("attach", protocol=1, sessionID=identity, kind="switch", generation=row["generation"])

        term = a.call("termStart", rows=24, cols=96, kind="panel")["id"]
        a.call("termInput", terminal=term, text="stty -echo; value=$$; printf 'BEGIN-%s-%s\\n' \"$value\" OK\n")
        _, data = collect(a, term, 0, b"-OK")
        pid = re.search(rb"BEGIN-(\d+)-OK", data).group(1)
        second = select(b, False)
        assert second["ticket"] != first["ticket"] and second["terminals"] == [{"id": term, "panel": True}]
        assert a.event("sessionMoved") is True
        a.drop()
        a = Connection(cmd)
        try:
            a.call("attach", protocol=1, sessionID=identity, ticket=first["ticket"])
        except RuntimeError as e:
            assert "moved to another device" in str(e)
        else:
            raise AssertionError("Old device reconnected automatically")
        b.call("termResume", terminal=term, sequence=0)
        offset, _ = collect(b, term, 0, b"BEGIN-" + pid + b"-OK")
        b.call("termInput", terminal=term, text="printf 'SAME-%s-%s\\n' \"$$\" \"$value\"\n")
        collect(b, term, offset, b"SAME-" + pid + b"-" + pid)
        assert b.call("detach")
        b.child.wait(timeout=5)
        a.drop()
        a = Connection(cmd)
        third = select(a, True)
        assert third["generation"] == 3 and third["terminals"] == second["terminals"]
        assert a.call("endSession")
        print("Switched the live and detached session, rejected stale recovery and retained the same shell")
    finally:
        for client in (a, b):
            if client.child.poll() is None:
                try:
                    client.call("endSession")
                except (EOFError, OSError, RuntimeError, TimeoutError):
                    pass
            client.drop()


def experiment(cmd, folder, pause, overflow=False, expire=False, retention=28800):
    c = Connection(cmd)
    resume = None
    try:
        hello = c.call("attach", protocol=1, path=folder)
        resume = ticket(hello)
        if expire:
            retention = 1800
        if retention != hello["retention"]:
            assert c.call("setRetention", retention=retention) == retention
        assert hello["only"] == ""
        assert isinstance(c.call("list", path=".")["entries"], list)
        info = c.call("termStart", rows=24, cols=96)
        term = info["id"]
        c.call("termInput", terminal=term, text="stty -echo; printf 'TEST-%s-%s\\n' BEGIN \"$$\"\n")
        offset, data = collect(c, term, 0, b"TEST-BEGIN-")
        match = re.search(rb"TEST-BEGIN-(\d+)", data)
        if not match:
            offset, more = collect(c, term, offset, b"\n")
            match = re.search(rb"TEST-BEGIN-(\d+)", data + more)
        assert match
        pid = match.group(1)
        bulk = r"head -c 2359296 /dev/zero | tr '\000' x; " if overflow else ""
        c.call("termInput", terminal=term, text=(
            "fairedit_value=retained; printf 'RUNNING-%s\\n' \"$fairedit_value\"; "
            "sleep 1; " + bulk + "printf 'OUTPUT-WHILE-AWAY-%s\\n' \"$$\"\n"
        ))
        offset, _ = collect(c, term, offset, b"RUNNING-retained")
        c.drop()
        print(f"Interrupted transport, shell PID {pid.decode()}, retention {retention} seconds", flush=True)
        deadline = time.monotonic() + pause
        while time.monotonic() < deadline:
            time.sleep(min(45, max(0, deadline-time.monotonic())))
            if pause > 60:
                print(f"Detached for {pause - max(0, deadline-time.monotonic()):.0f} seconds", flush=True)
        c = Connection(cmd)
        if expire:
            try:
                c.call("attach", **resume)
            except RuntimeError as exc:
                assert "expired" in str(exc)
                resume = None
                print("Expired session rejected after 30 minutes", flush=True)
                return
            c.call("endSession")
            resume = None
            raise AssertionError("Session did not expire after 30 minutes")
        second = c.call("attach", **resume)
        assert second["retention"] == retention
        assert second["generation"] == 2 and second["root"] == hello["root"]
        c.call("termResume", terminal=term, sequence=offset)
        offset, replay = collect(c, term, offset, b"OUTPUT-WHILE-AWAY-" + pid, overflow)
        if overflow:
            assert (2 << 20) - 8192 <= len(replay) <= 2 << 20
            print("Replay reported a gap and delivered the retained tail", flush=True)
        assert replay.count(b"OUTPUT-WHILE-AWAY-") == 1 and b"RUNNING-retained" not in replay
        c.call("termInput", terminal=term, text="printf 'AFTER-%s-%s\\n' \"$$\" \"$fairedit_value\"\n")
        offset, _ = collect(c, term, offset, b"AFTER-" + pid + b"-retained")
        print("Recovered the same shell, variable and missing output without duplicates", flush=True)
        assert c.call("endSession")
        resume = None
        c.child.wait(timeout=5)
    finally:
        c.drop()
        if resume:
            closer = Connection(cmd)
            try:
                closer.call("attach", **resume)
                closer.call("endSession")
            except (RuntimeError, EOFError, TimeoutError):
                pass
            finally:
                closer.drop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", help="SSH host alias. Omit to use the local bridge.")
    parser.add_argument("--binary", type=Path, default=ROOT / "out/faird")
    parser.add_argument("--pause", type=float, default=2.0)
    parser.add_argument("--overflow", action="store_true", help="Overflow the detached terminal ring")
    parser.add_argument("--switch", action="store_true", help="Also switch a test session between two clients")
    lease = parser.add_mutually_exclusive_group()
    lease.add_argument("--retention", type=int, choices=[1800, 28800, 604800], default=28800)
    lease.add_argument("--expire", action="store_true", help="Wait for the real 30-minute lease to expire")
    parser.add_argument("folder")
    args = parser.parse_args()
    cmd = SSH + ["--", args.host, 'exec "$HOME/.fairedit/faird" --bridge'] if args.host else [str(args.binary), "--bridge"]
    pause = 1807 if args.expire else max(3 if args.overflow else 2, args.pause)
    experiment(cmd, args.folder, pause, args.overflow, args.expire, args.retention)
    if args.switch:
        switch_devices(cmd, str(Path(args.folder).resolve()) if not args.host else args.folder)
