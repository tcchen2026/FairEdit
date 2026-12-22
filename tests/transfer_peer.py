"""Framed in-memory peer for the native transfer tests. No filesystem access."""
import base64
import json
import struct
import sys

incoming = sys.stdin.buffer
outgoing = sys.stdout.buffer
content = bytearray()
size = None
while header := incoming.read(4):
    length, = struct.unpack(">I", header)
    assert 0 < length < (512 << 10)
    request = json.loads(incoming.read(length))
    op = request["op"]
    args = request["args"]
    path = args.get("path")
    data = None
    if op == "uploadBegin":
        assert path == "incoming/source.bin"
        size = args["total"]
        content.clear()
    elif op == "uploadWrite":
        assert args["offset"] == len(content)
        block = base64.b64decode(args["bytes"], validate=True)
        assert 0 < len(block) <= 256 << 10
        content.extend(block)
    elif op == "uploadFinish":
        assert size == len(content)
    elif op == "read":
        start, count = args["offset"], args["length"]
        assert 0 < count <= 256 << 10 and args["version"] == "snapshot"
        if path == "disconnect" and start:
            break
        chunk = content[start:start + count]
        if path == "short":
            chunk = chunk[:-1]
        data = {"offset": str(start + (path == "wrong-offset")), "bytes": base64.b64encode(chunk).decode()}
    elif op == "stat":
        data = {"size": str(len(content)), "version": "changed" if path == "changed" else "snapshot"}
    else:
        raise AssertionError(op)
    message = json.dumps({"id": request["id"], "data": data}).encode()
    outgoing.write(struct.pack(">I", len(message)) + message)
    outgoing.flush()
