package main

import (
	"bytes"
	"os"
	slashpath "path"
	"path/filepath"
	"strings"
	"sync"
)

const maxSearchFile = 32 << 20

// Filter names before stat. Ambiguous extensions such as .ts, .svg and .dat
// stay eligible. Manual opens never consult this list.
func binaryExtension(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".jpg", ".jpeg", ".jpe", ".jfif", ".png", ".gif", ".webp", ".bmp", ".ico", ".cur", ".tif", ".tiff", ".heic", ".heif", ".avif", ".psd", ".exr", ".dds", ".xcf", ".icns",
		".mp3", ".aac", ".ogg", ".oga", ".opus", ".wav", ".flac", ".m4a", ".wma", ".aif", ".aiff", ".mid", ".midi",
		".mp4", ".mpeg", ".mpg", ".avi", ".mov", ".mpv", ".m4v", ".mkv", ".webm", ".flv", ".wmv", ".vob",
		".zip", ".gz", ".bz2", ".xz", ".zst", ".lz4", ".7z", ".rar", ".tar", ".tgz", ".tbz", ".tbz2", ".txz", ".cab", ".iso", ".dmg", ".deb", ".rpm", ".apk", ".jar", ".war", ".ear", ".whl", ".nupkg",
		".bin", ".exe", ".dll", ".pdb", ".com", ".o", ".obj", ".a", ".lib", ".so", ".dylib", ".elf", ".wasm", ".class", ".pyc", ".pyo", ".rlib", ".rmeta", ".dex", ".ko",
		".eot", ".woff", ".woff2", ".ttf", ".otf", ".ttc",
		".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp", ".epub",
		".sqlite", ".sqlite3", ".db", ".mdb", ".parquet", ".npy", ".npz", ".pkl", ".h5", ".hdf5", ".onnx", ".safetensors":
		return true
	}
	return false
}

func gitPath(path string) bool {
	for _, component := range strings.Split(filepath.ToSlash(path), "/") {
		if strings.EqualFold(component, ".git") {
			return true
		}
	}
	return false
}

// Check bytes already read for matching. Never run a charset detector on the
// literal path. A binary header on a misleading file name is still excluded.
func binaryHeader(b []byte) bool {
	b = b[:min(len(b), sampleSize)]
	return binarySignature(b) || bytes.IndexByte(b, 0) >= 0 || bytes.HasPrefix(b, boms["UTF-16LE"]) || bytes.HasPrefix(b, boms["UTF-16BE"])
}

// Keep only negative decisions inferred from bytes. Suffix and size are
// cheaper to test directly than to store for millions of paths.
const skipCapacity = 4096
const skipPathLimit = 512

type skipCache struct {
	mu      sync.RWMutex
	entries map[string]string
	order   []string
	next    int
}

func (c *skipCache) contains(path string, st os.FileInfo) bool {
	c.mu.RLock()
	key, ok := c.entries[path]
	c.mu.RUnlock()
	return ok && key == version(st)
}

func (c *skipCache) remember(path string, st os.FileInfo) {
	if len(path) > skipPathLimit {
		return
	}
	key := version(st)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]string)
	}
	if _, ok := c.entries[path]; !ok {
		if len(c.order) < skipCapacity {
			c.order = append(c.order, path)
		} else {
			delete(c.entries, c.order[c.next])
			c.order[c.next] = path
			c.next = (c.next + 1) % skipCapacity
		}
	}
	c.entries[path] = key
}

func (c *skipCache) clear() {
	c.mu.Lock()
	c.entries = nil
	c.order = nil
	c.next = 0
	c.mu.Unlock()
}

// Each worker pins at most one verified parent. A replaced directory cannot
// turn queued sibling reads into a walk through a symlink.
type searchFolder struct {
	path    string
	dir     *os.Root
	maxSize int64
}

func (p *searchFolder) close() {
	if p.dir != nil {
		p.dir.Close()
		p.dir = nil
	}
}

func (p *searchFolder) file(w *workspace, path string, allowLegacy bool) (*os.File, os.FileInfo, bool) {
	parent, name := slashpath.Dir(path), slashpath.Base(path)
	if p.dir == nil || p.path != parent {
		p.close()
		dir, err := w.directoryRoot(parent)
		if err != nil {
			return nil, nil, true
		}
		p.path, p.dir = parent, dir
	}
	limit := p.maxSize
	if limit <= 0 || limit > maxSearchFile {
		limit = maxSearchFile
	}
	st, err := p.dir.Lstat(name)
	if err != nil || !st.Mode().IsRegular() || st.Size() > limit {
		return nil, nil, true
	}
	if st.Size() == 0 {
		return nil, nil, false
	}
	if !allowLegacy && w.skips.contains(path, st) {
		return nil, nil, true
	}
	f, err := p.dir.OpenFile(name, readFlags, 0)
	if err != nil {
		return nil, nil, true
	}
	now, err := f.Stat()
	if err != nil || !os.SameFile(st, now) || now.Size() > limit {
		f.Close()
		return nil, nil, true
	}
	return f, now, false
}
