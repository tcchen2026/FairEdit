# Local measurements

These observations describe the Linux prototype on one virtual machine on 2026-12-21 unless a section gives another date. The host exposed eight x86-64 virtual CPUs, 62 GiB of RAM and a memory-backed `/dev/shm`. The Go toolchain was 1.24.4. Other workloads were running. No cache flush, CPU pinning or network transport was involved.

## Global search

`tests/search_bench.py` writes a deterministic corpus of short source lines. Sixteen files contain a mixed-case, 14-byte ASCII marker. The current fixture uses `FairEditNeedle`. For each corpus and each binary, the test launches a workspace, completes an initial handshake, then sends each query three times. It checks counts, completion and skipped files. Timings start when the Python client sends a request and end on the first nonempty batch or the completion event. They include local stdio and framing. The sidebar's input delay and rendering happen outside this measurement.

The earlier development binary scanned lines sequentially through a regular expression. The current binary used up to four workers, raw byte matching, ASCII-only case folding, a reusable buffer per worker and immediate first-hit delivery. The change in timing includes all of those differences. The earlier build predates the first repository commit.

The table reports median milliseconds for a case-insensitive literal search for the marker.

| Files | Size each | Earlier first result | Current first result | Earlier full scan | Current full scan |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 4,096 | 32 KiB | 194.53 | 2.36 | 1,559.00 | 29.70 |
| 16,384 | 1 KiB | 124.81 | 6.54 | 398.12 | 94.23 |
| 16 | 8 MiB | 183.25 | 3.65 | 1,417.73 | 9.65 |

For the 4,096-file corpus, an exact-case search took 25.25 ms and a case-insensitive search for an absent string took 31.41 ms. Different run orders, a busy machine, short queries, more hits and storage latency can change the figures substantially. This benchmark measures a repeated pattern in memory. It does not estimate physical disk bandwidth or remote performance.

Run the benchmark from the repository root. Additional backend executable paths can be passed to compare builds on the same corpus.

```sh
TMPDIR=/dev/shm python3 -B tests/search_bench.py --shape all --runs 3 out/faird
```

### Search latency and cancellation on 2026-12-22

Build 149cc34 used the same literal matcher with ordered cancellation. The table gives median milliseconds over nine searches for the case-insensitive marker. Both filesystems were memory-backed. The local client spoke to faird over stdio. The SSH client used an established connection to the ARM64 Raspberry Pi, with the same build running on the host through the workspace bridge. Median round-trip time for a ping was 1.3–1.4 ms. The figures exclude SSH startup, the 200 ms typing delay and drawing results.

| Files | Size each | Local first hit | Local complete | SSH first hit | SSH complete |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 4,096 | 32 KiB | 3.42 | 28.00 | 5.08 | 59.03 |
| 16,384 | 1 KiB | 4.41 | 62.72 | 7.03 | 85.81 |
| 16 | 8 MiB | 3.42 | 9.98 | 6.44 | 44.16 |

A separate local run split 128 MiB across 131,072 files of 1 KiB each. Over seven repetitions the median first hit took 33.58 ms and completion took 539.70 ms. Searching for an absent filename took 44.23 ms. A common word reached the 1,000-result ceiling in 2.99 ms and reported a partial scan. The process peaked at 13.84 MiB of resident memory. Use the same command above with `--shape many --runs 7` for the marker and absent-content tests.

Twenty successive search starts followed immediately by cancellation took a median of 0.27 ms for the cancellation acknowledgment locally on the 131,072-file corpus and 1.55 ms over SSH on the 16,384-file corpus. The next full search returned all 16 matches on each machine. The acknowledgment means the server signalled cancellation. A filesystem call already in progress can finish later.

On a local checkout exported with `git archive 149cc34`, searching for `terminal` found 409 matching lines in 3.03 ms across 159 scanned files. Real projects vary with filesystem metadata costs, cache state, file distribution and result volume. These measurements do not predict cold-disk or wide-area network performance.

## Responsiveness and failure handling

| Test | Observed result |
| --- | --- |
| 1,000,000 empty files in one directory | The first 256 entries arrived over stdio in 0.73 ms in one release run. Directory creation and UI painting were excluded. |
| File descriptor soft limit of 32 | Listing, search cancellation, watchers, terminal I/O and the Git worker passed in a separate 4,096-file run. |
| 1,200 rapid file creations | The busy directory changed to manual refresh. A quiet watched sibling remained live. |
| Paused Git process | File open and shell echo completed together in 1.4 ms in the million-entry test run, while the isolated test Git worker was stopped. The Git request timed out. The workspace remained usable. |
| Sparse file | A read at byte `1099511627776` returned the expected marker. The desktop jumped to the end with Ctrl+End. |
| 32-bit and 64-bit targets | MIPS32 big-endian and little-endian soft-float binaries and the ARM and ARM64 binaries passed ELF checks, saves, large offsets, Git status and PNG preview in QEMU user mode. QEMU invoked the workers separately. Actual MIPS and 32-bit ARM hardware remain untested. |

The directory stress test creates and then unlinks a million temporary files. Use a temporary filesystem with sufficient free inodes and memory.

```sh
TMPDIR=/dev/shm python3 -B tests/workspace.py --width 1000000
(ulimit -Sn 32 && python3 -B tests/workspace.py --width 4096)
python3 -B tests/cross.py
python3 -B tests/desktop.py
```

## A million symbolic links under a 32-descriptor limit

On 2026-12-22 the Go test process ran with both soft and hard descriptor limits set to 32. Each run created a fresh directory on `/dev/shm` with one ordinary file and 1,000,000 symbolic links. Link targets alternated among the directory itself, a missing name and the ordinary file. All 3,907 picker pages were checked. Every link was labeled and blocked. A literal search found exactly one match.

| In-process operation | Median of three runs |
| --- | ---: |
| First workspace page of 256 entries | 0.101 ms |
| First picker page with an absent name prefix | 0.208 ms |
| Literal search through the directory | 287.11 ms |

The picker returns an empty page with a continuation cursor after checking 1,024 candidates for this prefix. The timings exclude fixture creation, cleanup, serialization, SSH and UI rendering. The search follows the full listing and can benefit from cached filesystem metadata. These timings describe this memory-backed test only.

The default test uses 1,281 links. Use the following command on Linux to repeat the larger run with sufficient free inodes and memory.

```sh
cd faird
CGO_ENABLED=0 FAIREDIT_TEST_LINKS=1000000 go test \
  -exec 'env TMPDIR=/dev/shm prlimit --nofile=32:32 --' \
  -count=3 -timeout 3m -run '^TestLinkHeavyDirectory$' -v ./...
```

## Remote checks on an ARM64 Raspberry Pi

The SSH tests used temporary workspaces and system OpenSSH. Two independent detached sessions measured the lease using real elapsed time. The desktop and server were also upgraded while these sessions were detached.

| Test | Observed result |
| --- | --- |
| 1,770 seconds offline | Reattached to the same shell PID. The shell variable survived and the output produced offline arrived once. |
| 1,807 seconds offline | Reattachment was rejected as expired. The session process and test shell had exited. |
| 2.25 MiB of output while disconnected | The first retained chunk reported a gap. The 2 MiB ring preserved the tail, including the completion marker. |
| Transport stopped during a desktop edit | The dirty Monaco model and original terminal resumed. Saving updated the remote file and Git status. A same-name local control file remained unchanged. |
| Manual disconnect | The lower-left status control paused retries until the user selected reconnect. Returning to local opened one empty window. |
| Server versions | A same-day build with different commit digits and a test client dated one day earlier both connected. The installed server digest remained unchanged. Both client notices were visible. |
| Managed upgrade | In a separate temporary home on the Raspberry Pi, a running older shell was detached. After replacing the executable, the new bridge recovered the old shell and its variable. A fresh session reported the newer build. |
| Remote operations | Directory listing, Git status, search, single-file restrictions, a 1 GiB seek and image and Markdown previews passed. |

The server starts the lease when it observes disconnection. Client and host shutdown, a new login policy, network conditions or terminating the daemon can change the outcome. See the [SSH test commands](../GUIDE.md#build-and-test).

The sparse test exercises random access and bounded transfer. It provides no measurement of a full 1 TiB scan. These observations establish neither latency guarantees nor parity with EmEditor.
