package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

// A bridge can browse before attaching. There is no workspace, daemon,
// repository lookup, watch or terminal until the user picks a path.
func selectRemote(in io.Reader, out io.Writer) (request, error) {
	var picker remotePicker
	defer picker.close()
	for {
		var q request
		if err := readFrameLimit(in, &q, 16<<10); err != nil {
			return q, err
		}
		if q.Args.Protocol != protocolVersion || (q.Op != "browse" && q.Op != "sessions") {
			return q, nil
		}
		var page M
		var err error
		if q.Op == "sessions" {
			page, err = listSessions(sessionDirectory())
		} else {
			page, err = picker.list(q.Args)
		}
		reply := M{"id": q.ID, "data": page}
		if err != nil {
			reply["error"] = err.Error()
		}
		if err := writeFrame(out, reply); err != nil {
			return q, err
		}
	}
}

type remotePicker struct {
	cursor *cursor
	hidden bool
	prefix string
	serial uint64
}

func (p *remotePicker) close() {
	if p.cursor != nil {
		p.cursor.file.Close()
		p.cursor = nil
	}
}

func (p *remotePicker) list(a Args) (M, error) {
	if a.HomeOnly {
		home, err := remotePath("~")
		if err != nil {
			return nil, err
		}
		return M{"dir": home, "entries": []entry{}, "cursor": "", "skipped": 0}, nil
	}
	if len(a.Query) > 255 || strings.ContainsAny(a.Query, "/\x00") {
		return nil, errors.New("Invalid file name prefix.")
	}
	if a.Cursor != "" {
		c := p.cursor
		if c == nil || time.Since(c.used) >= cursorLifetime || a.Cursor != fmt.Sprint(p.serial) ||
			a.Path != c.path || p.hidden != a.Hidden || p.prefix != a.Query {
			return nil, errors.New("Page expired. Refresh the folder.")
		}
	} else {
		p.close()
		path, err := remotePath(a.Path)
		if err != nil {
			return nil, err
		}
		path = filepath.Clean(path)
		if !utf8.ValidString(path) || len(path) > 4096 {
			return nil, errors.New("Invalid remote path.")
		}
		if err := checkParents(path, os.Lstat); err != nil {
			return nil, err
		}
		st, err := os.Lstat(path)
		if err != nil {
			return nil, err
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return nil, errSymlink
		}
		if !st.IsDir() {
			if !st.Mode().IsRegular() || a.Query != "" {
				return nil, errors.New("Select a regular file or folder.")
			}
			return M{"dir": filepath.Dir(path), "file": filepath.Base(path), "entries": []entry{}, "cursor": "", "skipped": 0}, nil
		}
		dir, err := os.OpenFile(path, readFlags, 0)
		if err != nil {
			return nil, err
		}
		now, err := dir.Stat()
		if err != nil || !os.SameFile(st, now) {
			dir.Close()
			return nil, errors.New("Directory changed. Refresh the folder.")
		}
		p.cursor = &cursor{file: dir, path: path}
		p.hidden, p.prefix = a.Hidden, a.Query
	}

	c := p.cursor
	entries := make([]entry, 0, pageSize)
	next, skipped := "", 0
	// A sparse prefix or a directory of hidden files must never turn one
	// completion request into an unbounded directory scan.
	for scanned := 0; scanned < 4*pageSize && len(entries) < pageSize; {
		count := min(pageSize-len(entries), 4*pageSize-scanned)
		batch, err := c.file.ReadDir(count + 1 - len(c.pending))
		if err != nil && err != io.EOF {
			p.close()
			return nil, err
		}
		batch = append(c.pending, batch...)
		c.pending = nil
		if len(batch) > count {
			c.pending = batch[count:]
			batch = batch[:count]
		}
		scanned += len(batch)
		for _, item := range batch {
			name := item.Name()
			if !utf8.ValidString(name) || strings.ContainsAny(name, "\r\n") {
				skipped++
				continue
			}
			if !a.Hidden && strings.HasPrefix(name, ".") && !strings.HasPrefix(a.Query, ".") {
				continue
			}
			if !strings.HasPrefix(name, a.Query) {
				continue
			}
			entries = append(entries, directoryEntry(item))
		}
		if len(c.pending) == 0 {
			p.close()
			break
		}
	}
	if p.cursor != nil {
		c.used = time.Now()
		p.serial++
		next = fmt.Sprint(p.serial)
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Dir != entries[j].Dir {
			return entries[i].Dir
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	return M{"dir": c.path, "entries": entries, "cursor": next, "skipped": skipped}, nil
}
