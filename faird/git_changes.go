package main

import (
	"bytes"
	"errors"
	"sort"
	"strings"
	"time"
)

type gitPair struct {
	before, after gitEntry
}

type commitDiff struct {
	revision string
	parent   int
	base     string
	message  string
	files    map[string]gitPair
	partial  bool
}

func (d *commitDiff) summary() M {
	files := make(map[string]string, len(d.files))
	for path, pair := range d.files {
		status := "M"
		switch {
		case pair.before.mode == 0:
			status = "A"
		case pair.after.mode == 0:
			status = "D"
		case pair.before.mode&gitTypeMask != pair.after.mode&gitTypeMask:
			status = "T"
		}
		files[path] = status
	}
	return M{"files": files, "partial": d.partial, "base": d.base, "message": d.message}
}

func (s *store) commitRoot(revision string) (objectID, []byte, error) {
	if revision == "" {
		return objectID{}, nil, nil
	}
	id, err := parseID(revision)
	if err != nil {
		return objectID{}, nil, errUnsupported
	}
	body, err := s.object(id, "commit", 0)
	if err != nil || len(body) < 46 || !bytes.HasPrefix(body, []byte("tree ")) || body[45] != '\n' {
		return objectID{}, nil, errUnsupported
	}
	root, err := parseID(string(body[5:45]))
	if err != nil || root == (objectID{}) {
		return objectID{}, nil, errUnsupported
	}
	return root, body, nil
}

func (s *store) directory(id objectID) (tree, error) {
	if id == (objectID{}) {
		return nil, nil
	}
	raw, err := s.object(id, "tree", 0)
	if err != nil {
		return nil, err
	}
	dir := tree{}
	err = walkGitTree(raw, func(name string, entry gitEntry) error {
		s.budget -= len(name) + 128
		if s.budget < 0 || len(dir) >= 50000 || entry.mode == 0 || entry.ID == (objectID{}) || gitPath(name) {
			return errUnsupported
		}
		if _, exists := dir[name]; exists {
			return errUnsupported
		}
		dir[name] = entry
		return nil
	})
	return dir, err
}

// Read the commit and compare tree IDs first. A change in one subdirectory
// must not require flattening both complete trees or reading unrelated blobs.
func (w *workspace) commitChanges(revision string, parent int) (*commitDiff, error) {
	s := &store{w: w, budget: 16 << 20}
	deadline := time.Now().Add(1200 * time.Millisecond)
	after, body, err := s.commitRoot(revision)
	if err != nil || revision == "" {
		return nil, errors.New("Cannot read this commit.")
	}
	meta, err := parseHistoryCommit(revision, body)
	if err != nil || parent < 0 || parent >= max(1, len(meta.Parents)) {
		return nil, errors.New("Cannot read the selected parent.")
	}
	d := &commitDiff{revision: revision, parent: parent, files: map[string]gitPair{}}
	_, message, _ := bytes.Cut(body, []byte("\n\n"))
	d.message = commitText(message, 8192)
	if len(meta.Parents) != 0 {
		d.base = meta.Parents[parent]
	}
	before, _, err := s.commitRoot(d.base)
	if err != nil {
		return nil, errors.New("Parent commit unavailable. This may be a shallow clone.")
	}
	remaining := 192 << 10
	var walk func(objectID, objectID, string, int) bool
	walk = func(left, right objectID, prefix string, depth int) bool {
		if left == right {
			return true
		}
		if depth > 48 || len(prefix) > 4096 || time.Now().After(deadline) {
			return false
		}
		a, err := s.directory(left)
		if err != nil {
			return false
		}
		b, err := s.directory(right)
		if err != nil {
			return false
		}
		names := make([]string, 0, len(a)+len(b))
		for name, entry := range a {
			if b[name] != entry {
				names = append(names, name)
			}
		}
		for name := range b {
			if _, found := a[name]; !found {
				names = append(names, name)
			}
		}
		sort.Strings(names)
		for _, name := range names {
			path := prefix + name
			if w.validEntry(path) != nil {
				d.partial = true
				continue
			}
			old, next := a[name], b[name]
			var dirA, dirB objectID
			// A file becoming a directory represents one deletion followed
			// by the additions beneath the new directory, and vice versa.
			if old.mode == 040000 {
				dirA, old = old.ID, gitEntry{}
			}
			if next.mode == 040000 {
				dirB, next = next.ID, gitEntry{}
			}
			if old != next {
				remaining -= len(path) + 12
				if len(d.files) >= 2000 || remaining < 0 {
					return false
				}
				d.files[path] = gitPair{old, next}
			}
			if dirA != dirB && !walk(dirA, dirB, path+"/", depth+1) {
				return false
			}
		}
		return true
	}
	if !walk(before, after, "", 0) {
		d.partial = true
	}
	return d, nil
}

// Worktree requests already know the paths from the status snapshot. Resolve
// only their containing trees. Share those directories for this batch alone.
type treeLookup struct {
	store *store
	root  objectID
	dirs  map[objectID]tree
}

func (t *treeLookup) find(path string) (gitEntry, error) {
	id := t.root
	for id != (objectID{}) {
		dir, seen := t.dirs[id]
		if !seen {
			var err error
			dir, err = t.store.directory(id)
			if err != nil {
				return gitEntry{}, err
			}
			t.dirs[id] = dir
		}
		name, rest, nested := strings.Cut(path, "/")
		entry := dir[name]
		if !nested && entry.mode != 040000 {
			return entry, nil
		}
		if !nested || entry.mode != 040000 {
			break
		}
		id, path = entry.ID, rest
	}
	return gitEntry{}, nil
}
