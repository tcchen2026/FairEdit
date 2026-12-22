package main

import (
	"bufio"
	"errors"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
)

type gitRequest struct {
	Op, Cursor, Kind, Revision string
	Paths                      []string
	Parent, Page               int
	Full                       bool
}

// Status, history and diffs use independent workers. Each worker handles
// one request at a time, so a slow comparison never blocks a status scan.
type gitClient struct {
	lock    sync.Mutex
	cmd     *exec.Cmd
	in      io.WriteCloser
	out     io.ReadCloser
	answers chan M
	stopped chan struct{}
	retry   time.Time
	idle    *time.Timer
}

func (g *gitClient) stop() {
	if g.idle != nil {
		g.idle.Stop()
		g.idle = nil
	}
	if g.cmd == nil {
		return
	}
	g.in.Close()
	g.out.Close()
	_ = g.cmd.Process.Kill()
	g.stopped = make(chan struct{})
	go func(cmd *exec.Cmd, done chan struct{}) { cmd.Wait(); close(done) }(g.cmd, g.stopped)
	g.cmd = nil
}
func (g *gitClient) close() { g.lock.Lock(); defer g.lock.Unlock(); g.stop() }
func (g *gitClient) start(w *workspace) error {
	if time.Now().Before(g.retry) {
		return errors.New("Git refresh paused")
	}
	if g.stopped != nil {
		select {
		case <-g.stopped:
			g.stopped = nil
		default:
			return errors.New("Previous Git scan is stopping")
		}
	}
	exe, e := os.Executable()
	if e != nil {
		return e
	}
	cmd := exec.Command(exe, "--git-server", w.base)
	prepareWorker(cmd)
	cmd.Env = []string{"GOMEMLIMIT=96MiB", "GOMAXPROCS=1"}
	in, e := cmd.StdinPipe()
	if e != nil {
		return e
	}
	out, e := cmd.StdoutPipe()
	if e != nil {
		in.Close()
		return e
	}
	if e = cmd.Start(); e != nil {
		in.Close()
		out.Close()
		return e
	}
	answers := make(chan M, 1)
	go func() {
		defer close(answers)
		for {
			var packet M
			if readFrame(out, &packet) != nil {
				return
			}
			if packet["changed"] == true {
				select {
				case w.output <- M{"id": 0, "event": "gitDirty"}:
				default:
				}
			} else {
				select {
				case answers <- packet:
				default:
					return
				}
			}
		}
	}()
	g.in, g.out, g.cmd, g.answers = in, out, cmd, answers
	return nil
}
func (g *gitClient) query(w *workspace, q gitRequest) (any, error) {
	if !g.lock.TryLock() {
		return nil, errors.New("Git is busy")
	}
	defer g.lock.Unlock()
	if w.disconnected() {
		return nil, errors.New("workspace disconnected")
	}
	if g.cmd == nil {
		if e := g.start(w); e != nil {
			return nil, e
		}
	}
	// Diff pages are reconstructible. Reclaim the worker and its one cached
	// large comparison after the user stops browsing.
	if g == &w.diff {
		if g.idle != nil {
			g.idle.Stop()
		}
		var t *time.Timer
		t = time.AfterFunc(90*time.Second, func() {
			g.lock.Lock()
			defer g.lock.Unlock()
			if g.idle == t {
				g.stop()
			}
		})
		g.idle = t
	}
	if writeFrame(g.in, q) == nil {
		select {
		case data := <-g.answers:
			if data != nil {
				if message, ok := data["error"].(string); ok {
					return nil, errors.New(message)
				}
				return data, nil
			}
		case <-time.After(3 * time.Second):
		}
	}
	g.stop()
	g.retry = time.Now().Add(10 * time.Second)
	return nil, errors.New("Git " + q.Op + " unavailable")
}

func (w *workspace) serveGit() {
	defer w.root.Close()
	var c gitCache
	var history gitHistory
	var diff diffWorker
	reader := bufio.NewReader(os.Stdin)
	var writing sync.Mutex
	send := func(m M) error { writing.Lock(); defer writing.Unlock(); return writeFrame(os.Stdout, m) }
	var watcher *fsnotify.Watcher
	var active, upstream string
	defer func() {
		if watcher != nil {
			watcher.Close()
		}
	}()
	for {
		var q gitRequest
		if readFrameLimit(reader, &q, 192<<10) != nil {
			return
		}
		if q.Op == "history" || q.Op == "gitCommitFiles" || q.Op == "gitDiff" {
			var page M
			var err error
			if q.Op == "history" {
				page, err = history.page(w, q.Cursor)
			} else {
				page, err = diff.query(w, q)
			}
			if err != nil {
				page = M{"error": err.Error()}
			}
			if send(page) != nil {
				return
			}
			continue
		}
		if q.Op != "status" {
			return
		}
		tip, err := w.historyTip()
		if err == nil && (watcher == nil || active != tip.ref || upstream != tip.tracking) {
			if watcher != nil {
				watcher.Close()
			}
			active, upstream = tip.ref, tip.tracking
			watcher = w.watchGit(active, upstream, send)
		}
		data, ref := c.status(w)
		if err == nil && data["available"] == true {
			data["historyKey"] = tip.key()
			data["detached"] = tip.ref == ""
			if tip.oid != "" {
				data["revision"] = tip.oid
			}
		}
		if send(data) != nil {
			return
		}
		if ref != active {
			if send(M{"changed": true}) != nil {
				return
			}
		}
	}
}

func (w *workspace) watchGit(ref, upstream string, send func(M) error) *fsnotify.Watcher {
	fs, e := fsnotify.NewWatcher()
	if e != nil {
		return nil
	}
	targets := map[string]bool{
		".git/index": true, ".git/HEAD": true, ".git/packed-refs": true,
		".git/info/exclude": true, ".git/config": true, ".git/shallow": true,
	}
	for _, name := range []string{ref, upstream} {
		if name != "" {
			targets[".git/"+name] = true
		}
	}
	dirs := map[string]bool{}
	remaining := int(descriptorBudget() / 2)
	for name := range targets {
		p := path.Dir(name)
		for p != "." {
			s, err := w.lstat(p)
			if err == nil && s.Mode().Type() == os.ModeDir {
				if !dirs[p] {
					if w.reserveWatch(p, &remaining) {
						_ = fs.Add(filepath.Join(w.base, p))
					}
					dirs[p] = true
				}
				break
			}
			targets[p] = true
			p = path.Dir(p)
		}
	}
	go func() {
		var changed bool
		tick := time.NewTicker(350 * time.Millisecond)
		defer tick.Stop()
		events := 0
		for {
			select {
			case e, ok := <-fs.Events:
				if !ok {
					return
				}
				events++
				if events > 300 {
					fs.Close()
					_ = send(M{"changed": true})
					return
				}
				p, err := filepath.Rel(w.base, e.Name)
				if err == nil && targets[filepath.ToSlash(p)] {
					changed = true
				}
			case _, ok := <-fs.Errors:
				if !ok {
					return
				}
				changed = true
			case <-tick.C:
				if changed && send(M{"changed": true}) != nil {
					return
				}
				changed = false
				events = 0
			}
		}
	}()
	return fs
}
