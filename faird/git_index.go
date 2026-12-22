package main

import (
	"bytes"
	"crypto/sha1"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

type gitCache struct {
	indexVersion, revision string
	index, head            tree
	work                   map[string]cachedBlob
}
type cachedBlob struct {
	version string
	id      objectID
}

func (c *gitCache) loadIndex(w *workspace) (tree, error) {
	f, err := w.open(".git/index", false)
	if errors.Is(err, os.ErrNotExist) {
		return tree{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() > 8<<20 {
		return nil, errUnsupported
	}
	if c.index != nil && c.indexVersion == version(st) {
		return c.index, nil
	}
	data, err := readRange(f, 0, st.Size())
	if err != nil {
		return nil, err
	}
	parsed, err := parseIndex(data)
	if err != nil {
		return nil, err
	}
	now, e := w.lstat(".git/index")
	if e != nil || version(now) != version(st) {
		return nil, errUnsupported
	}
	c.indexVersion = version(st)
	c.index = parsed
	return parsed, nil
}

// Git's on-disk paths are sorted and relative to the worktree root.
// Reject unsupported mandatory extensions before making a snapshot visible.
func parseIndex(raw []byte) (tree, error) {
	if len(raw) < 32 || string(raw[:4]) != "DIRC" {
		return nil, errUnsupported
	}
	v, n := order.Uint32(raw[4:]), order.Uint32(raw[8:])
	if v < 2 || v > 4 || n > 50000 {
		return nil, errUnsupported
	}
	sum := sha1.Sum(raw[:len(raw)-20])
	if !bytes.Equal(sum[:], raw[len(raw)-20:]) {
		return nil, errUnsupported
	}
	entries := make(tree, n)
	b := raw[12 : len(raw)-20]
	prev := ""
	total := 0
	for i := uint32(0); i < n; i++ {
		if len(b) < 63 {
			return nil, errUnsupported
		}
		e := gitEntry{mode: order.Uint32(b[24:])}
		copy(e.ID[:], b[40:60])
		flags := order.Uint16(b[60:])
		stage := (flags >> 12) & 3
		off := 62
		if flags&0x4000 != 0 {
			if v == 2 || len(b) < 65 {
				return nil, errUnsupported
			}
			ext := order.Uint16(b[62:])
			if ext & ^uint16(0x4000) != 0 {
				return nil, errUnsupported
			}
			e.skip = ext != 0
			off += 2
		}
		prefix := ""
		if v == 4 {
			removed := 0
			for {
				if off >= len(b) || removed > 4096 {
					return nil, errUnsupported
				}
				c := b[off]
				off++
				removed = removed<<7 | int(c&127)
				if c < 128 {
					break
				}
				removed++
			}
			if removed > len(prev) {
				return nil, errUnsupported
			}
			prefix = prev[:len(prev)-removed]
		}
		k := bytes.IndexByte(b[off:], 0)
		if k < 0 || len(prefix)+k > 4096 {
			return nil, errUnsupported
		}
		path := prefix + string(b[off:off+k])
		total += len(path)
		if total > 12<<20 || !utf8.ValidString(path) || path == "." || !filepath.IsLocal(path) || filepath.ToSlash(filepath.Clean(path)) != path || strings.HasPrefix(path, ".git/") {
			return nil, errUnsupported
		}
		if path < prev || (path == prev && (stage == 0 || entries[path].stages == 0)) {
			return nil, errUnsupported
		}
		if stage != 0 {
			mask := uint8(1 << (stage - 1))
			if entries[path].stages >= mask {
				return nil, errUnsupported
			}
			e.stages = entries[path].stages | mask
		}
		prev = path
		consumed := off + k + 1
		if v < 4 {
			consumed = (consumed + 7) &^ 7
		}
		if consumed > len(b) {
			return nil, errUnsupported
		}
		b = b[consumed:]
		entries[path] = e
	}
	for len(b) > 0 {
		if len(b) < 8 || b[0] < 'A' || b[0] > 'Z' {
			return nil, errUnsupported
		}
		size := order.Uint32(b[4:])
		if size > uint32(len(b)-8) {
			return nil, errUnsupported
		}
		b = b[8+size:]
	}
	return entries, nil
}
