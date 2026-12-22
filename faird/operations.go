package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"time"
)

const maxDeletion = 4096

var errChanged = errors.New("The selection changed on disk. Refresh the folder and try again.")

func (w *workspace) validEntry(name string) error {
	if w.only != "" || name == "." || !w.allowed(name) || gitPath(name) || len(name) > 4096 {
		return errors.New("Choose a path within the workspace, outside Git metadata.")
	}
	return nil
}

func (w *workspace) checkEntry(name string) error {
	if err := w.validEntry(name); err != nil {
		return err
	}
	return checkParents(name, w.root.Lstat)
}

func (w *workspace) entryInfo(name string) (os.FileInfo, error) {
	if err := w.validEntry(name); err != nil {
		return nil, err
	}
	info, err := w.root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() && !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("Cannot change symbolic links or special files.")
	}
	return info, nil
}

// Every publication is relative to pinned parent directories. Never
// implement no-replace with a separate existence check and plain rename.
func (w *workspace) moveEntry(from, to string) error {
	source, err := w.open(path.Dir(from), true)
	if err != nil {
		return err
	}
	defer source.Close()
	dest, err := w.open(path.Dir(to), true)
	if err != nil {
		return err
	}
	defer dest.Close()
	return renameExclusive(source, path.Base(from), dest, path.Base(to))
}

type deletion struct {
	path string
	info os.FileInfo
}

// Bound the confirmation snapshot by time, entry count, path bytes and depth.
// Nothing is removed while preparing it. A second pass identifies any changes
// between showing the confirmation dialog and receiving the user's answer.
func (w *workspace) deletionPlan(name string) ([]deletion, string, error) {
	until := time.Now().Add(3 * time.Second)
	var plan []deletion
	var count, size int
	limit := errors.New("Folder is too large or slow to delete safely. Select fewer items.")
	h := sha256.New()
	var visit func(string, int) error
	visit = func(p string, depth int) error {
		count++
		size += len(p)
		if count > maxDeletion || depth > 48 || size > 2<<20 || time.Now().After(until) {
			return limit
		}
		if w.disconnected() {
			return errors.New("Workspace disconnected.")
		}
		st, err := w.entryInfo(p)
		if err != nil {
			return err
		}
		if st.IsDir() {
			f, err := w.open(p, true)
			if err != nil {
				return err
			}
			names, err := f.Readdirnames(maxDeletion - count + 1)
			f.Close()
			if err != nil && err != io.EOF {
				return err
			}
			if len(names)+count > maxDeletion {
				return limit
			}
			sort.Strings(names)
			for _, child := range names {
				if err := visit(path.Join(p, child), depth+1); err != nil {
					return err
				}
			}
		}
		fmt.Fprintf(h, "%s\x00%s\x00%d\n", p, version(st), st.Mode())
		plan = append(plan, deletion{p, st})
		return nil
	}
	err := visit(name, 0)
	return plan, fmt.Sprintf("%x", h.Sum(nil)), err
}

func (w *workspace) changeEntry(op string, a Args) (M, error) {
	w.saves.Lock()
	defer w.saves.Unlock()
	if err := w.checkEntry(a.Path); err != nil {
		return nil, err
	}
	if w.disconnected() {
		return nil, errors.New("Workspace disconnected.")
	}
	switch op {
	case "mkdir":
		return nil, w.root.Mkdir(a.Path, 0777)
	case "create":
		f, err := w.root.OpenFile(a.Path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0666)
		if err != nil {
			return nil, err
		}
		return nil, f.Close()
	case "inspectEntry", "delete":
		if op == "inspectEntry" && a.Kind != "delete" {
			s, err := w.entryInfo(a.Path)
			if err != nil {
				return nil, err
			}
			return M{"dir": s.IsDir(), "version": version(s), "count": 1}, nil
		}
		plan, token, err := w.deletionPlan(a.Path)
		if err != nil {
			return nil, err
		}
		if op == "inspectEntry" {
			return M{"dir": plan[len(plan)-1].info.IsDir(), "version": token, "count": len(plan)}, nil
		}
		if token != a.Version {
			return nil, errChanged
		}
		for i, item := range plan {
			s, err := w.entryInfo(item.path)
			if err == nil && (!os.SameFile(s, item.info) || !s.IsDir() && version(s) != version(item.info)) {
				err = errChanged
			}
			if err == nil {
				err = w.root.Remove(item.path)
			}
			if err != nil {
				return nil, fmt.Errorf("Removed %d of %d entries. Refresh the folder. %w", i, len(plan), err)
			}
		}
		w.skips.clear()
		return nil, nil
	case "rename":
		if err := w.checkEntry(a.To); err != nil {
			return nil, err
		}
		if a.To == a.Path || strings.HasPrefix(a.To, a.Path+"/") {
			return nil, errors.New("Choose a different destination outside the source.")
		}
		s, err := w.entryInfo(a.Path)
		if err != nil {
			return nil, err
		}
		if version(s) != a.Version {
			return nil, errChanged
		}
		if err = w.moveEntry(a.Path, a.To); err != nil {
			return nil, err
		}
		w.skips.clear()
		now, err := w.root.Lstat(a.To)
		if err != nil || !os.SameFile(now, s) {
			return nil, errors.New("Move completed but the destination changed. Refresh the folder.")
		}
		return M{"dir": now.IsDir(), "version": version(now), "count": 1}, nil
	}
	return nil, errors.New("Unknown file operation.")
}
