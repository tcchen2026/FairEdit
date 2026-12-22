package main

import (
	"bytes"
	"crypto/sha1"
	"errors"
	"fmt"
	"io"
	"os"
	slashpath "path"
	"runtime"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

type gitScan struct {
	w           *workspace
	cache       *gitCache
	index, head tree
	files       map[string]string
	links       []string
	plainLinks  bool
	replyBytes  int
	partial     bool
	deadline    time.Time
	remaining   int64
	count       int
	next        map[string]cachedBlob
}

func (s *gitScan) room() bool {
	if s.count >= 8192 || len(s.files) >= 2000 || s.replyBytes >= 1<<20 || time.Now().After(s.deadline) {
		s.partial = true
		return false
	}
	return true
}

func (s *gitScan) mark(path, status string, link bool) {
	s.files[path] = status
	s.replyBytes += len(path) + 12
	if link {
		s.links = append(s.links, path)
		s.replyBytes += len(path) + 4
	}
}

func (s *gitScan) workingChange(path string, entry gitEntry, st os.FileInfo) string {
	kind := entry.mode & gitTypeMask
	if kind != gitRegular && kind != gitSymlink {
		s.partial = true
		return " "
	}
	if st.Mode()&os.ModeSymlink != 0 {
		if kind != gitSymlink {
			return "T"
		}
		return s.linkChange(path, entry, st)
	}
	if st.IsDir() {
		return "D"
	}
	if !st.Mode().IsRegular() {
		s.partial = true
		return " "
	}
	if kind == gitSymlink && !s.plainLinks {
		return "T"
	}
	if kind == gitRegular && runtime.GOOS != "windows" && (entry.mode&0100 > 0) != (st.Mode().Perm()&0100 > 0) {
		return "M"
	}
	key := version(st)
	item, found := s.cache.work[path]
	if !found || item.version != key {
		if st.Size() > editableSize || s.remaining < st.Size() {
			s.partial = true
			return " "
		}
		s.remaining -= st.Size()
		file, e := s.w.open(path, false)
		if e != nil {
			s.partial = true
			return " "
		}
		defer file.Close()
		h := sha1.New()
		fmt.Fprintf(h, "blob %d%c", st.Size(), 0)
		if _, e = io.CopyN(h, file, st.Size()); e != nil || checkVersion(file, st) != nil {
			s.partial = true
			return " "
		}
		item.version = key
		copy(item.id[:], h.Sum(nil))
	}
	s.next[path] = item
	if item.id != entry.ID {
		return "M"
	}
	return " "
}

func (s *gitScan) check(path string) {
	idx, tracked := s.index[path]
	head, committed := s.head[path]
	if idx.stages != 0 {
		// Bits 0, 1 and 2 represent the base, ours and theirs in the index.
		st, err := s.w.lstat(path)
		xy := [...]string{"", "DD", "AU", "UD", "UA", "DU", "AA", "UU"}[idx.stages]
		s.mark(path, xy, err == nil && st.Mode()&os.ModeSymlink != 0)
		return
	}
	staged, unstaged := " ", " "
	if s.head != nil {
		switch {
		case committed && !tracked:
			staged = "D"
		case !committed && tracked:
			staged = "A"
		case idx.mode&gitTypeMask != head.mode&gitTypeMask:
			staged = "T"
		case idx.ID != head.ID || idx.mode != head.mode:
			staged = "M"
		}
	}
	link := (!tracked && head.mode&gitTypeMask == gitSymlink) || idx.mode&gitTypeMask == gitSymlink
	if tracked && !idx.skip {
		st, e := s.w.lstat(path)
		if errors.Is(e, os.ErrNotExist) || errors.Is(e, errLinkedParent) {
			unstaged = "D"
		} else if e != nil {
			s.partial = true
		} else {
			link = st.Mode()&os.ModeSymlink != 0
			unstaged = s.workingChange(path, idx, st)
		}
	}
	if staged+unstaged != "  " {
		s.mark(path, staged+unstaged, link)
	}
}

type ignoreRule struct {
	dir, pat        string
	folder, negated bool
}

func (s *gitScan) rules(existing []ignoreRule, dir, file string) []ignoreRule {
	raw, err := s.w.smallFile(file, 64<<10)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) && !errors.Is(err, errSymlink) {
			s.partial = true
		}
		return existing
	}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if len(line) > 512 || len(existing) > 512 {
			s.partial = true
			break
		}
		r := ignoreRule{dir: dir, folder: strings.HasSuffix(line, "/"), negated: strings.HasPrefix(line, "!")}
		r.pat = strings.TrimPrefix(strings.TrimSuffix(line, "/"), "!")
		existing = append(existing, r)
	}
	return existing
}

func ignored(rules []ignoreRule, path string, isDir bool) bool {
	skip := false
	for _, r := range rules {
		if r.folder && !isDir {
			continue
		}
		name := strings.TrimPrefix(path, r.dir)
		pat := strings.TrimPrefix(r.pat, "**/")
		if !strings.Contains(pat, "/") {
			name = slashpath.Base(path)
		}
		pat = strings.TrimPrefix(pat, "/")
		if strings.HasSuffix(pat, "/**") && strings.HasPrefix(name, strings.TrimSuffix(pat, "**")) {
			skip = !r.negated
			continue
		}
		if ok, _ := slashpath.Match(pat, name); ok {
			skip = !r.negated
		}
	}
	return skip
}

// The tracked pass visits indexed paths independently of ignore rules.
func (s *gitScan) untracked(dir string, rules []ignoreRule, depth int) {
	if depth > min(40, s.w.maxDepth) || len(dir) > 4096 || !s.room() {
		s.partial = true
		return
	}
	f, err := s.w.open(dir, true)
	if err != nil {
		s.partial = true
		return
	}
	defer f.Close()
	prefix := dir + "/"
	if dir == "." {
		prefix = ""
	}
	rules = s.rules(rules, prefix, prefix+".gitignore")
	for s.room() {
		entries, e := f.ReadDir(128)
		// Inspect sibling files first. A large subtree can consume the
		// remaining result budget before the first visible page gets badges.
		var subdirs []string
		for _, ent := range entries {
			if !s.room() {
				return
			}
			item := directoryEntry(ent)
			if strings.EqualFold(item.Name, ".git") || (item.Blocked && !item.Symlink) {
				continue
			}
			s.count++
			p := prefix + item.Name
			if idx, ok := s.index[p]; ok && (!item.Dir || idx.mode&gitTypeMask == gitSubmodule) {
				continue
			}
			if !utf8.ValidString(p) {
				s.partial = true
				continue
			}
			if ignored(rules, p, item.Dir) {
				continue
			}
			if item.Dir {
				if noisy(item.Name) {
					s.partial = true
					continue
				}
				subdirs = append(subdirs, p)
			} else if s.files[p] == "" {
				s.mark(p, "??", item.Symlink)
			}
		}
		for _, sub := range subdirs {
			if !s.room() {
				return
			}
			s.untracked(sub, rules, depth+1)
		}
		if e != nil {
			if e != io.EOF {
				s.partial = true
			}
			return
		}
	}
}

func (c *gitCache) status(w *workspace) (M, string) {
	label, oid, ref, e := w.head()
	if e != nil {
		if _, e := w.lstat(".git"); e == nil {
			return M{"available": false, "partial": true}, ""
		}
		return M{"available": false}, ""
	}
	partial := M{"available": true, "head": label, "partial": true}
	plain, valid := false, true
	if data, e := w.smallFile(".git/config", 128<<10); e == nil {
		plain, valid = plainLinkCheckout(string(data))
		raw := bytes.ToLower(data)
		if bytes.Contains(raw, []byte("objectformat")) || bytes.Contains(raw, []byte("refstorage")) {
			return partial, ref
		}
	} else if !errors.Is(e, os.ErrNotExist) {
		valid = false
	}
	index, e := c.loadIndex(w)
	if e != nil {
		return partial, ref
	}
	if c.head == nil || c.revision != oid {
		c.head, _ = w.readCommit(oid)
		c.revision = oid
	}
	s := gitScan{
		w: w, cache: c, index: index, head: c.head, plainLinks: plain,
		partial: c.head == nil || !valid, deadline: time.Now().Add(1600 * time.Millisecond),
		remaining: 16 << 20, files: map[string]string{}, next: map[string]cachedBlob{},
	}
	if _, e = w.lstat(".gitattributes"); e == nil {
		s.partial = true
	}
	keys := make([]string, 0, len(index))
	for k := range index {
		keys = append(keys, k)
	}
	for k := range c.head {
		if _, ok := index[k]; !ok {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		if !s.room() {
			break
		}
		s.count++
		s.check(k)
	}
	s.untracked(".", s.rules(nil, "", ".git/info/exclude"), 0)
	c.work = s.next
	if _, newOID, newRef, e := w.head(); e != nil || newRef != ref || newOID != oid {
		return partial, newRef
	}
	if st, e := w.lstat(".git/index"); e == nil && version(st) != c.indexVersion {
		return partial, ref
	}
	return M{"available": true, "head": label, "files": s.files, "symlinks": s.links, "partial": s.partial}, ref
}
