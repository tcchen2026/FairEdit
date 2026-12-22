"""Measure workspace search over stdio with a repeatable source-like corpus."""

import argparse
from pathlib import Path
import statistics
import tempfile
import time

import workspace


def populate(root, count, size):
    lines = b"".join(
        f"export const item{i:04} = getValue(config, 'feature_{i:04}', entry => entry.id);\n".encode()
        for i in range(1500)
    )
    content = (lines * (size // len(lines) + 1))[:size - 64]
    for i in range(count):
        folder = root / f"pkg{i // 128:04}"
        if i % 128 == 0:
            folder.mkdir()
        suffix = b"\n// FairEditNeedle\n" if i % max(1, count // 16) == 0 else b"\n// source\n"
        (folder / f"source_{i:05}.ts").write_bytes(content + suffix.ljust(64))


def measure(c, query, sensitive):
    start = time.perf_counter()
    c.request("search", query=query, token="measure", kind="text", caseSensitive=sensitive)
    first = None
    count = 0
    while True:
        b = c.event("search", timeout=50)
        if b["items"] and first is None:
            first = time.perf_counter() - start
        count += len(b["items"])
        if b["done"]:
            assert not b["skipped"] and not b["partial"], b
            return first, time.perf_counter() - start, count, b["scanned"]


def run(root, binary, runs, mib):
    workspace.BIN = binary.resolve()
    c = workspace.Client(root)
    try:
        c.request("info")
        for query, sensitive in [("faireditneedle", False), ("FairEditNeedle", True), ("missingsymbol", False)]:
            results = [measure(c, query, sensitive) for _ in range(runs)]
            elapsed = statistics.median(x[1] for x in results)
            total = results[0][2]
            assert total == (0 if query=="missingsymbol" else 16), results
            first = round(statistics.median(x[0] for x in results)*1000, 2) if total else "-"
            print(f"{binary} query={query} hits={total} files={results[0][3]} first_ms={first} "
                  f"total_ms={elapsed*1000:.2f} MiB/s={mib/elapsed:.1f}",flush=True)
    finally:
        c.close()


if __name__=="__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path, nargs="*", default=[workspace.BIN])
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--shape", choices=["normal","small","large","many","all"], default="normal")
    options=parser.parse_args()
    for shape,count,size in [("normal",4096,32768), ("small",16384,1024), ("large",16,8<<20), ("many",131072,1024)]:
        if options.shape not in ("all",shape):
            continue
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            populate(root,count,size)
            print(f"{shape}: {count} files, {size} bytes each, median of {options.runs}",flush=True)
            for binary in options.binary:
                run(root,binary,options.runs,count*size/2**20)
