// Package main implements the shared workspace service, SSH bridge and Git worker.
package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const frameLimit = 16 << 20

// build.sh stamps the desktop and every architecture from one Git commit.
var buildVersion = "v0.1.0-dev"

type M = map[string]any

type Args struct {
	Revision                                                  string
	Parent, Page                                              int
	Full                                                      bool
	Protocol                                                  int
	SessionID, Ticket                                         string
	Generation                                                uint64
	Account                                                   bool
	Sequence                                                  uint64
	Path, Text, Query, Token, Version, Encoding, Cursor, Kind string
	To                                                        string
	Total, MaxFileSize                                        int64
	Bytes                                                     []byte
	Paths                                                     []string
	Offset                                                    int64
	AppendLimit                                               *int64
	LogHint                                                   bool
	Rows, Cols, Terminal, Length, Retention                   int
	Regex, CaseSensitive, Hex, Normalize, Hidden, HomeOnly    bool
}
type request struct {
	ID   uint64
	Op   string
	Args Args
}

func readFrame(r io.Reader, target any) error {
	return readFrameLimit(r, target, frameLimit)
}

func readFrameLimit(r io.Reader, target any, limit uint32) error {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return err
	}
	n := binary.BigEndian.Uint32(hdr[:])
	if n == 0 || n > limit {
		return errors.New("invalid frame length")
	}
	b := make([]byte, n)
	if _, err := io.ReadFull(r, b); err != nil {
		return err
	}
	return json.Unmarshal(b, target)
}

func writeFrame(w io.Writer, obj any) error {
	b, err := json.Marshal(obj)
	if err != nil {
		return err
	}
	if len(b) > frameLimit {
		return errors.New("response too large")
	}
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(b)))
	if _, err = w.Write(hdr[:]); err != nil {
		return err
	}
	_, err = w.Write(b)
	return err
}

type workspace struct {
	base, only  string
	root        *os.Root
	output      chan M
	done        chan struct{}
	stop        sync.Once
	remote      bool
	sessionList func() (M, error)
	moved       atomic.Bool
	lease       time.Duration
	files       sync.Mutex
	cursors     map[string]*cursor
	cursorLimit int
	maxDepth    int
	serial      int
	saves       *sync.Mutex
	watches     *watchSet
	skips       skipCache
	searchMu    sync.Mutex
	search      *searchRun
	searchSlots chan struct{}
	git         gitClient
	history     gitClient
	diff        gitClient
	terms       *terminals
	uploads     uploadSlot
}

func openWorkspace(path string) (*workspace, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	abs, err = filepath.EvalSymlinks(abs)
	if err != nil {
		return nil, err
	}
	st, err := os.Stat(abs)
	if err != nil {
		return nil, err
	}
	only := ""
	if !st.IsDir() {
		if !st.Mode().IsRegular() {
			return nil, errors.New("select a regular file or folder")
		}
		only = filepath.Base(abs)
		abs = filepath.Dir(abs)
	}
	root, err := os.OpenRoot(abs)
	if err != nil {
		return nil, err
	}
	return newWorkspace(root, abs, only), nil
}

func newWorkspace(root *os.Root, abs, only string) *workspace {
	limit := descriptorBudget()
	return &workspace{
		base: abs, only: only, root: root, output: make(chan M, 40),
		done: make(chan struct{}), terms: &terminals{}, saves: &sync.Mutex{},
		cursors: map[string]*cursor{}, cursorLimit: max(1, min(48, int(limit)/4)),
		maxDepth: max(1, min(48, int(limit)/6)), searchSlots: make(chan struct{}, 2),
	}
}

// Resource owners check this under their own lock before allocating. A late
// request must not recreate a worker or cursor after the link is gone.
func (w *workspace) disconnected() bool {
	select {
	case <-w.done:
		return true
	default:
		return false
	}
}

func (w *workspace) enqueue(m M) {
	select {
	case w.output <- m:
	case <-w.done:
	}
}

func (w *workspace) event(name string, data any) {
	w.enqueue(M{"id": 0, "event": name, "data": data})
}

func (w *workspace) allowed(path string) bool {
	return filepath.IsLocal(path) && filepath.ToSlash(filepath.Clean(path)) == path && utf8.ValidString(path) &&
		!strings.ContainsRune(path, 0) && (w.only == "" || path == w.only)
}

var errLinkedParent = errors.New("Use a directory path without symbolic links.")
var errSymlink = errors.New("Symbolic links are not followed.")

// os.Root confines paths to the grant, but allows links inside it. Check the
// parent components as well. Lstat on the leaf preserves its type for Git.
func checkParents(name string, stat func(string) (os.FileInfo, error)) error {
	for i, c := range name {
		if i == 0 || c != '/' {
			continue
		}
		st, err := stat(name[:i])
		if err != nil {
			return err
		}
		if st.Mode().Type() != os.ModeDir {
			return errLinkedParent
		}
	}
	return nil
}

func (w *workspace) lstat(path string) (os.FileInfo, error) {
	if !w.allowed(path) {
		return nil, errors.New("outside the selected workspace")
	}
	if err := checkParents(path, w.root.Lstat); err != nil {
		return nil, err
	}
	return w.root.Lstat(path)
}

// Pin one checked parent for a run of sibling operations.
func (w *workspace) directoryRoot(path string) (*os.Root, error) {
	before, err := w.lstat(path)
	if err != nil {
		return nil, err
	}
	if before.Mode().Type() != os.ModeDir {
		return nil, errLinkedParent
	}
	dir, err := w.root.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	now, err := dir.Lstat(".")
	if err != nil || !os.SameFile(before, now) {
		dir.Close()
		return nil, errChanged
	}
	return dir, nil
}

// Never block waiting for a FIFO, and never open a device as a document.
func (w *workspace) open(path string, dir bool) (*os.File, error) {
	st, err := w.lstat(path)
	if err != nil {
		return nil, err
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return nil, errSymlink
	}
	if (dir && st.Mode().Type() != os.ModeDir) || (!dir && !st.Mode().IsRegular()) {
		return nil, errors.New("unsupported file type")
	}
	f, err := w.root.OpenFile(path, readFlags, 0)
	if err != nil {
		return nil, err
	}
	now, err := f.Stat()
	if err != nil || !os.SameFile(st, now) {
		f.Close()
		return nil, errors.New("path changed while opening")
	}
	return f, nil
}

func (w *workspace) dispatch(op string, a Args) (any, error) {
	switch op {
	case "info":
		return M{"root": w.base, "name": filepath.Base(w.base), "only": w.only}, nil
	case "ping":
		return true, nil
	case "sessions":
		if w.sessionList == nil {
			return nil, errors.New("Session listing requires SSH.")
		}
		return w.sessionList()
	case "readSettings", "saveSettings":
		return w.settings(a, op == "saveSettings")
	case "open":
		return w.document(a)
	case "previewImage":
		return w.previewImage(a)
	case "read":
		return w.window(a)
	case "save":
		return w.save(a)
	case "stat":
		return w.stat(a)
	case "findInFile":
		return w.findInFile(a)
	}
	if w.only != "" {
		return nil, errors.New("open a folder to use this action")
	}
	switch op {
	case "uploadBegin", "uploadWrite", "uploadFinish", "uploadCancel":
		return nil, w.receiveUpload(op, a)
	case "create", "mkdir", "inspectEntry", "rename", "delete":
		return w.changeEntry(op, a)
	case "list":
		return w.list(a)
	case "release":
		w.release(a.Cursor)
		return nil, nil
	case "watch":
		return w.watches.set(a.Paths, a.Sequence), nil
	case "clearSearchCache":
		w.skips.clear()
		return nil, nil
	case "git":
		return w.git.query(w, gitRequest{Op: "status"})
	case "gitHistory":
		if len(a.Cursor) > 48 {
			return nil, errors.New("Invalid Git history cursor")
		}
		return w.history.query(w, gitRequest{Op: "history", Cursor: a.Cursor})
	case "gitCommitFiles", "gitDiff":
		q := gitRequest{Op: op, Kind: a.Kind, Revision: a.Revision, Parent: a.Parent, Paths: a.Paths, Page: a.Page, Full: a.Full}
		if err := w.checkDiff(q); err != nil {
			return nil, err
		}
		return w.diff.query(w, q)
	case "ports":
		return listeningPorts()
	case "termStart":
		return w.terms.start(w, a)
	case "termResume":
		return w.terms.resume(w, a)
	case "termInput", "termResize", "termAck", "termClose":
		return nil, w.terms.command(w, op, a)
	}
	return nil, fmt.Errorf("unknown operation %q", op)
}

func (w *workspace) close() {
	w.detach()
	w.terms.closeAll()
}

func (w *workspace) detach() {
	w.stop.Do(func() { close(w.done) })
	w.cancelSearch("")
	w.terms.detach(w)
	w.git.close()
	w.history.close()
	w.diff.close()
	w.uploads.close()
	if w.watches != nil {
		w.watches.close()
	}
	w.files.Lock()
	for _, d := range w.cursors {
		d.file.Close()
	}
	w.files.Unlock()
	w.root.Close()
}

// Each attachment has fresh queues and request IDs. Only terminal state and
// the save lock survive reconnects. Never deliver a late reply on a new link.
// A user keeps a detached session for one of these durations, in seconds.
func validRetention(seconds int) bool {
	return slices.Contains([]int{1800, 28800, 604800}, seconds)
}

func (w *workspace) serve(r io.Reader, out io.Writer, conn *net.UnixConn) bool {
	if w.only == "" {
		w.watches = newWatchSet(w)
	}
	var writing sync.Mutex
	write := func(m M) error {
		writing.Lock()
		defer writing.Unlock()
		if conn != nil {
			timeout := 15 * time.Second
			if w.moved.Load() {
				timeout = 300 * time.Millisecond
			}
			conn.SetWriteDeadline(time.Now().Add(timeout))
		}
		return writeFrame(out, m)
	}
	go func() {
		for {
			select {
			case <-w.done:
				return
			case m := <-w.output:
				if write(m) != nil {
					if conn != nil {
						// A slow or sleeping peer can leave the reader blocked
						// enqueueing a reply behind a full output queue.
						w.stop.Do(func() { close(w.done) })
						conn.Close()
						return
					}
					os.Exit(1)
				}
			}
		}
	}()
	// Send the final notice through the same writer as regular replies.
	// An old device that misses it will get the same result on auto-resume.
	defer func() {
		if w.moved.Load() {
			_ = write(M{"id": 0, "event": "sessionMoved", "data": true})
		}
	}()
	// Reserve independent slots for interactive operations.
	work, control := make(chan struct{}, 8), make(chan struct{}, 16)
	reader := bufio.NewReader(r)
	for {
		if conn != nil {
			conn.SetReadDeadline(time.Now().Add(60 * time.Second))
		}
		var q request
		if w.moved.Load() || readFrame(reader, &q) != nil || w.moved.Load() {
			return false
		}
		// Only the connection reader changes the lease. A following detach
		// or EOF must see the duration we acknowledged, even on a busy link.
		if conn != nil && q.Op == "setRetention" {
			if validRetention(q.Args.Retention) {
				w.lease = time.Duration(q.Args.Retention) * time.Second
				w.enqueue(M{"id": q.ID, "data": q.Args.Retention})
			} else {
				w.enqueue(M{"id": q.ID, "error": "Unsupported session retention."})
			}
			continue
		}
		if conn != nil && (q.Op == "endSession" || q.Op == "detach") {
			_ = write(M{"id": q.ID, "data": true})
			return q.Op == "endSession"
		}
		// Record starts and cancellations in wire order. A delayed regexp
		// compiler must never resurrect a search after the user stops it.
		if q.Op == "cancelSearch" {
			w.cancelSearch(q.Args.Token)
			w.enqueue(M{"id": q.ID, "data": nil})
			continue
		}
		pool := work
		if strings.HasPrefix(q.Op, "term") || q.Op == "ping" {
			pool = control
		}
		select {
		case pool <- struct{}{}:
		default:
			w.enqueue(M{"id": q.ID, "error": "Workspace busy, retry shortly"})
			continue
		}
		run := func() (any, error) { return w.dispatch(q.Op, q.Args) }
		if q.Op == "search" && w.only == "" {
			search := w.prepareSearch(q.Args)
			run = func() (any, error) { return nil, search.start() }
		}
		go func() {
			defer func() { <-pool }()
			data, err := run()
			m := M{"id": q.ID, "data": data}
			if err != nil {
				m["error"] = err.Error()
			}
			w.enqueue(m)
		}()
	}
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--version" {
		fmt.Println("faird", buildVersion)
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "--image-worker" {
		if renderImage(os.Stdin, os.Stdout) != nil {
			os.Exit(1)
		}
		return
	}
	if handled, err := remoteCommand(os.Args[1:]); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "Usage: faird --stdio PATH | --git-server PATH | --bridge")
		os.Exit(2)
	}
	w, err := openWorkspace(os.Args[2])
	if err != nil {
		var req request
		if readFrame(os.Stdin, &req) == nil {
			writeFrame(os.Stdout, M{"id": req.ID, "error": err.Error()})
		}
		return
	}
	switch os.Args[1] {
	case "--stdio":
		w.serve(os.Stdin, os.Stdout, nil)
		w.close()
	case "--git-server":
		w.serveGit()
	default:
		os.Exit(2)
	}
}

type cursor struct {
	file    *os.File
	path    string
	used    time.Time
	pending []os.DirEntry
}
