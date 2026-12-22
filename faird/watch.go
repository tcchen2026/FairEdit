package main

import (
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
)

func noisy(path string) bool {
	for _, p := range strings.Split(path, "/") {
		switch p {
		case ".git", "node_modules", "target", "build", "dist", ".cache", ".venv", "__pycache__", "out":
			return true
		}
	}
	return false
}

const maxWatches = 48

// The kqueue backend enumerates and opens children when adding a directory.
// Count only enough names to reject a wide directory. Spend at most half
// the descriptor budget across the visible directories, in priority order.
func (w *workspace) reserveWatch(path string, remaining *int) bool {
	if runtime.GOOS != "darwin" {
		return true
	}
	if *remaining < 1 {
		return false
	}
	d, err := w.open(path, true)
	if err != nil {
		return false
	}
	defer d.Close()
	items, err := d.ReadDir(*remaining)
	if err != nil && err != io.EOF || len(items) >= *remaining {
		return false
	}
	// A kqueue directory watch may open its children. Degrade to manual
	// refresh rather than follow links or open devices and pipes.
	for _, item := range items {
		if directoryEntry(item).Blocked {
			return false
		}
	}
	*remaining -= 1 + len(items)
	return true
}

type watchSet struct {
	sequence uint64
	mu       sync.Mutex
	w        *workspace
	fs       *fsnotify.Watcher
	paths    map[string]string
	paused   map[string]bool
	counts   map[string]int
	dirty    map[string]bool
	statsAt  time.Time
}

func newWatchSet(w *workspace) *watchSet {
	fs, _ := fsnotify.NewWatcher()
	t := &watchSet{w: w, fs: fs, paths: map[string]string{}, paused: map[string]bool{}, counts: map[string]int{}, dirty: map[string]bool{}, statsAt: time.Now()}
	if fs != nil {
		go t.run()
	}
	return t
}

func (t *watchSet) close() {
	if t.fs != nil {
		t.fs.Close()
	}
}

func (t *watchSet) set(paths []string, sequence uint64) []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if sequence > 0 && sequence < t.sequence {
		return []string{}
	}
	t.sequence = sequence
	wanted := map[string]string{}
	var manual = []string{}
	remaining := int(descriptorBudget() / 2)
	for i, p := range paths {
		if i >= maxWatches || t.fs == nil || !t.w.allowed(p) || noisy(p) || t.paused[p] || !t.w.reserveWatch(p, &remaining) {
			manual = append(manual, p)
			continue
		}
		if st, err := t.w.lstat(p); err != nil || st.Mode().Type() != os.ModeDir {
			manual = append(manual, p)
			continue
		}
		wanted[filepath.Join(t.w.base, p)] = p
	}
	for name := range t.paths {
		if _, ok := wanted[name]; !ok {
			t.remove(name)
		}
	}
	for name, p := range wanted {
		if _, ok := t.paths[name]; ok {
			continue
		}
		if t.fs.Add(name) != nil {
			manual = append(manual, p)
			continue
		}
		t.paths[name] = p
	}
	return manual
}
func (t *watchSet) remove(name string) {
	_ = t.fs.Remove(name)
	delete(t.paths, name)
	delete(t.counts, name)
}

func (t *watchSet) run() {
	tick := time.NewTicker(400 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case e, ok := <-t.fs.Events:
			if !ok {
				return
			}
			dir := filepath.Dir(e.Name)
			t.mu.Lock()
			if time.Since(t.statsAt) > time.Second {
				clear(t.counts)
				t.statsAt = time.Now()
			}
			if p, ok := t.paths[dir]; ok {
				t.counts[dir]++
				if t.counts[dir] > 300 {
					t.remove(dir)
					if len(t.paused) > 512 {
						clear(t.paused)
					}
					t.paused[p] = true
					t.dirty[p] = true
				} else if !strings.HasPrefix(filepath.Base(e.Name), ".fairedit-") && filepath.Base(e.Name) != ".git" {
					if _, exists := t.dirty[p]; !exists {
						t.dirty[p] = false
					}
				}
			}
			t.mu.Unlock()
		case _, ok := <-t.fs.Errors:
			if !ok {
				return
			}
			t.mu.Lock()
			for name, p := range t.paths {
				t.paused[p] = true
				t.dirty[p] = true
				t.remove(name)
			}
			t.mu.Unlock()
		case <-tick.C:
			t.mu.Lock()
			if len(t.dirty) > 0 {
				select {
				case t.w.output <- M{"id": 0, "event": "directories", "data": t.dirty}:
					t.dirty = map[string]bool{}
				default:
				}
			}
			t.mu.Unlock()
		}
	}
}
