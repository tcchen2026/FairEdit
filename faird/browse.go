package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const pageSize = 256
const cursorLifetime = 2 * time.Minute

type entry struct {
	Name    string `json:"name"`
	Dir     bool   `json:"dir,omitempty"`
	Blocked bool   `json:"blocked,omitempty"`
	Symlink bool   `json:"symlink,omitempty"`
}

// Share one type decision across both directory listings and recursive walks.
// Never resolve a target just to display or classify a link.
func directoryEntry(item os.DirEntry) entry {
	kind := item.Type()
	return entry{
		Name:    item.Name(),
		Dir:     kind == os.ModeDir,
		Blocked: kind != os.ModeDir && !kind.IsRegular(),
		Symlink: kind&os.ModeSymlink != 0,
	}
}

func (w *workspace) release(id string) {
	w.files.Lock()
	c := w.cursors[id]
	delete(w.cursors, id)
	w.files.Unlock()
	if c != nil {
		c.file.Close()
	}
}

func (w *workspace) keepCursor(c *cursor) string {
	w.files.Lock()
	defer w.files.Unlock()
	if w.disconnected() {
		c.file.Close()
		return ""
	}
	oldest := ""
	for id, d := range w.cursors {
		if time.Since(d.used) >= cursorLifetime || d.path == c.path {
			d.file.Close()
			delete(w.cursors, id)
		} else if oldest == "" || d.used.Before(w.cursors[oldest].used) {
			oldest = id
		}
	}
	if len(w.cursors) >= w.cursorLimit {
		w.cursors[oldest].file.Close()
		delete(w.cursors, oldest)
	}
	w.serial++
	id := fmt.Sprint(w.serial)
	c.used = time.Now()
	w.cursors[id] = c
	return id
}

func (w *workspace) list(a Args) (M, error) {
	var c *cursor
	if a.Cursor != "" {
		w.files.Lock()
		c = w.cursors[a.Cursor]
		delete(w.cursors, a.Cursor)
		w.files.Unlock()
		if c == nil {
			return nil, errors.New("Page expired. Refresh the folder.")
		}
		if time.Since(c.used) >= cursorLifetime {
			c.file.Close()
			return nil, errors.New("Page expired. Refresh the folder.")
		}
		if c.path != a.Path {
			c.file.Close()
			return nil, errors.New("invalid directory page")
		}
	} else {
		file, err := w.open(a.Path, true)
		if err != nil {
			return nil, err
		}
		c = &cursor{file: file, path: a.Path}
	}
	batch, err := c.file.ReadDir(pageSize + 1 - len(c.pending))
	if err != nil && err != io.EOF {
		c.file.Close()
		return nil, err
	}
	items := append(c.pending, batch...)
	more := len(items) > pageSize
	next := ""
	if more {
		c.pending = []os.DirEntry{items[pageSize]}
		items = items[:pageSize]
		next = w.keepCursor(c)
	} else {
		c.file.Close()
	}
	out := make([]entry, 0, len(items))
	skipped := 0
	for _, x := range items {
		if x.Name() == ".git" {
			continue
		}
		if !utf8.ValidString(x.Name()) {
			skipped++
			continue
		}
		out = append(out, directoryEntry(x))
	}
	if !more && a.Cursor == "" {
		sort.Slice(out, func(i, j int) bool {
			if out[i].Dir != out[j].Dir {
				return out[i].Dir
			}
			return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
		})
	}
	return M{"entries": out, "cursor": next, "skipped": skipped}, nil
}
