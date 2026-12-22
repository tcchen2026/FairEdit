package main

import (
	"crypto/sha1"
	"fmt"
	"os"
	"path"
	"strings"
)

const (
	gitTypeMask  = 0o170000
	gitRegular   = 0o100000
	gitSymlink   = 0o120000
	gitSubmodule = 0o160000
	maxLinkBytes = 4096
)

// A repository can check links out as ordinary files containing their text.
// Only read the local core.symlinks setting. Never evaluate config includes.
func plainLinkCheckout(config string) (bool, bool) {
	core, plain := false, false
	for _, line := range strings.Split(config, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			section, _, ok := strings.Cut(line[1:], "]")
			core = ok && strings.EqualFold(strings.TrimSpace(section), "core")
			continue
		}
		if !core {
			continue
		}
		key, value, set := strings.Cut(line, "=")
		if !strings.EqualFold(strings.TrimSpace(key), "symlinks") {
			continue
		}
		if !set {
			plain = false
			continue
		}
		if i := strings.IndexAny(value, "#;"); i >= 0 {
			value = value[:i]
		}
		switch strings.ToLower(strings.Trim(strings.TrimSpace(value), "\"")) {
		case "", "false", "no", "off", "0":
			plain = true
		case "true", "yes", "on", "1":
			plain = false
		default:
			return false, false
		}
	}
	return plain, true
}

func (s *gitScan) linkChange(name string, entry gitEntry, before os.FileInfo) string {
	parent, err := s.w.open(path.Dir(name), true)
	if err != nil {
		s.partial = true
		return " "
	}
	data, err := readLinkIn(parent, path.Base(name))
	parent.Close()
	if err != nil || int64(len(data)) > s.remaining {
		s.partial = true
		return " "
	}
	after, err := s.w.lstat(name)
	if err != nil || !os.SameFile(before, after) || after.Mode()&os.ModeSymlink == 0 || version(before) != version(after) {
		s.partial = true
		return " "
	}
	s.remaining -= int64(len(data))
	h := sha1.New()
	fmt.Fprintf(h, "blob %d%c", len(data), 0)
	h.Write(data)
	if objectID(h.Sum(nil)) != entry.ID {
		return "M"
	}
	return " "
}
