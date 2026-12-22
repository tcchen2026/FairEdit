package main

import (
	"errors"
	"fmt"
	"os"
	"path"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	diffBatch    = 6
	autoDiffSize = 256 << 10
)

type diffSide struct {
	Mode   string `json:"mode"`
	Size   string `json:"size"`
	Format string `json:"format"`
}

type filePatch struct {
	State   string    `json:"state"`
	Before  diffSide  `json:"before"`
	After   diffSide  `json:"after"`
	Added   int       `json:"added"`
	Removed int       `json:"removed"`
	Coarse  bool      `json:"coarse"`
	Pages   int       `json:"pages"`
	Hunks   patchPage `json:"hunks,omitempty"`
}

type diffWorker struct {
	index  gitCache
	commit *commitDiff
	// Keep only the last manually expanded, paginated result. Retain no blobs.
	last    gitRequest
	summary filePatch
	pages   []patchPage
}

func (w *workspace) checkDiff(q gitRequest) error {
	bad := errors.New("Invalid Git comparison.")
	if len(q.Kind) > 16 || q.Parent < 0 || q.Parent >= 16 || q.Page < 0 || q.Page > 2048 {
		return bad
	}
	if q.Revision != "" || q.Kind == "commit" || q.Op == "gitCommitFiles" {
		if _, err := parseID(q.Revision); err != nil {
			return bad
		}
	}
	if q.Op == "gitCommitFiles" {
		if len(q.Paths) != 0 {
			return bad
		}
		return nil
	}
	switch q.Kind {
	case "commit", "working", "staged", "unstaged":
	default:
		return bad
	}
	if len(q.Paths) < 1 || len(q.Paths) > diffBatch || (q.Full && len(q.Paths) != 1) || (!q.Full && q.Page != 0) {
		return bad
	}
	for _, p := range q.Paths {
		if w.validEntry(p) != nil {
			return bad
		}
	}
	return nil
}

func sideMode(mode uint32) string {
	if mode == 0 {
		return ""
	}
	return strconv.FormatUint(uint64(mode), 8)
}

func (s *store) diffBlob(e gitEntry, side *diffSide) ([]byte, error) {
	side.Mode = sideMode(e.mode)
	if e.stages != 0 {
		return nil, errUnmerged
	}
	var raw []byte
	switch e.mode & gitTypeMask {
	case 0:
		return nil, nil
	case gitSubmodule:
		raw = []byte(fmt.Sprintf("Subproject commit %x\n", e.ID))
	case gitRegular, gitSymlink:
		data, err := s.object(e.ID, "blob", 0)
		if err != nil {
			return nil, err
		}
		raw = data
	default:
		return nil, errUnsupported
	}
	side.Size = strconv.Itoa(len(raw))
	return raw, nil
}

// Only read the link text itself. Never dereference the target during a diff.
func (w *workspace) diskBlob(name string, side *diffSide, limit int) ([]byte, error) {
	st, err := w.lstat(name)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, errLinkedParent) || (err == nil && st.IsDir()) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	side.Size = strconv.FormatInt(st.Size(), 10)
	if st.Mode()&os.ModeSymlink != 0 {
		side.Mode = "120000"
		parent, err := w.open(path.Dir(name), true)
		if err != nil {
			return nil, err
		}
		defer parent.Close()
		b, err := readLinkIn(parent, path.Base(name))
		if err != nil {
			return nil, err
		}
		side.Size = strconv.Itoa(len(b))
		return b, nil
	}
	if !st.Mode().IsRegular() {
		return nil, errUnsupported
	}
	side.Mode = "100644"
	if runtime.GOOS != "windows" && st.Mode().Perm()&0100 != 0 {
		side.Mode = "100755"
	}
	if err := checkBlobSize(uint64(st.Size()), limit); err != nil {
		return nil, err
	}
	f, err := w.open(name, false)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	raw, err := readRange(f, 0, st.Size())
	if err != nil || int64(len(raw)) != st.Size() || checkVersion(f, st) != nil {
		return nil, conflict
	}
	return raw, nil
}

var errUnmerged = errors.New("unmerged Git index entry")
var errBinary = errors.New("binary content")
var errDecode = errors.New("cannot decode text without loss")

func decodePatch(raw []byte, side *diffSide) ([]string, error) {
	if side.Mode == "" {
		return nil, nil
	}
	sample := raw[:min(len(raw), sampleSize)]
	g := sniff(sample, len(sample) < len(raw))
	if g.name == "Binary" {
		return nil, errBinary
	}
	if overBudget(raw[g.bom:], g.name) {
		return nil, errBlobLarge
	}
	text, exact := decode(raw, g)
	if !exact {
		return nil, errDecode
	}
	if strings.ContainsRune(text, 0) {
		return nil, errBinary
	}
	if len(text) > editableSize*2 {
		return nil, errBlobLarge
	}
	side.Format = g.name
	if g.bom != 0 {
		side.Format += " BOM"
	}
	if strings.ContainsAny(text, "\n\r") {
		side.Format += " " + lineEnding(text)
	}
	lines := patchLines(text)
	if len(lines) > maxLines {
		return nil, errBlobLarge
	}
	for _, line := range lines {
		if len(line) > 64<<10 {
			return nil, errBlobLarge
		}
	}
	return lines, nil
}

func patchFailure(err error) string {
	switch {
	case errors.Is(err, errDeferBlob):
		return "deferred"
	case errors.Is(err, errBlobLarge):
		return "large"
	case errors.Is(err, errBinary):
		return "binary"
	case errors.Is(err, errDecode):
		return "encoding"
	case errors.Is(err, errUnmerged):
		return "conflict"
	case errors.Is(err, conflict):
		return "changed"
	default:
		return "unavailable"
	}
}

func (s *store) compare(name string, pair gitPair, disk, full bool, deadline time.Time) (filePatch, []patchPage) {
	p := filePatch{State: "text"}
	p.Before.Mode, p.After.Mode = sideMode(pair.before.mode), sideMode(pair.after.mode)
	var before, after []byte
	var err error
	if disk {
		after, err = s.w.diskBlob(name, &p.After, s.blobLimit)
	} else {
		after, err = s.diffBlob(pair.after, &p.After)
	}
	if err == nil {
		before, err = s.diffBlob(pair.before, &p.Before)
	}
	var a, b []string
	if err == nil {
		a, err = decodePatch(before, &p.Before)
	}
	if err == nil {
		b, err = decodePatch(after, &p.After)
	}
	if err != nil {
		p.State = patchFailure(err)
		return p, nil
	}
	pages, added, removed, coarse := linePatch(a, b, full, deadline)
	p.Added, p.Removed, p.Coarse = added, removed, coarse
	p.Pages = len(pages)
	if !full && len(pages) == 0 && (coarse || added+removed > 0) {
		p.State = "deferred"
		p.Coarse = false
	}
	return p, pages
}

func (d *diffWorker) query(w *workspace, q gitRequest) (M, error) {
	if err := w.checkDiff(q); err != nil {
		return nil, err
	}
	if q.Op == "gitCommitFiles" || q.Kind == "commit" {
		if d.commit == nil || d.commit.revision != q.Revision || d.commit.parent != q.Parent || (q.Op == "gitCommitFiles" && d.commit.partial) {
			c, err := w.commitChanges(q.Revision, q.Parent)
			if err != nil {
				return nil, err
			}
			d.commit = c
		}
		if q.Op == "gitCommitFiles" {
			return d.commit.summary(), nil
		}
	}
	if q.Full && q.Page > 0 && len(d.pages) > 0 && q.Kind == d.last.Kind && q.Revision == d.last.Revision &&
		q.Parent == d.last.Parent && q.Paths[0] == d.last.Paths[0] && q.Page <= len(d.pages) {
		p := d.summary
		p.Hunks = d.pages[q.Page-1]
		return M{"items": []filePatch{p}}, nil
	}
	deadline := time.Now().Add(650 * time.Millisecond)
	limit := autoDiffSize
	if q.Full {
		deadline = time.Now().Add(1500 * time.Millisecond)
		limit = editableSize
		d.pages = nil
	}
	lookup := treeLookup{store: &store{w: w, budget: 16 << 20}, dirs: make(map[objectID]tree)}
	var index tree
	if q.Kind != "commit" {
		_, head, _, err := w.head()
		if err != nil || head != q.Revision {
			return nil, errors.New("HEAD changed. Refresh Source Control.")
		}
		if q.Kind != "unstaged" {
			lookup.root, _, err = lookup.store.commitRoot(head)
			if err != nil {
				return nil, errors.New("Cannot read HEAD.")
			}
		}
		if q.Kind != "working" {
			index, err = d.index.loadIndex(w)
			if err != nil {
				return nil, errors.New("Cannot read the Git index.")
			}
		}
	}
	blobs := store{w: w, budget: 16 << 20, blobLimit: limit}
	items := make([]filePatch, 0, len(q.Paths))
	output := 0
	for _, name := range q.Paths {
		if len(items) > 0 && (time.Now().After(deadline) || output >= patchBytes || blobs.budget <= 0) {
			break
		}
		var pair gitPair
		var err error
		switch q.Kind {
		case "commit":
			var ok bool
			pair, ok = d.commit.files[name]
			if !ok {
				return nil, errors.New("Path does not belong to this commit.")
			}
		case "staged", "working":
			pair.before, err = lookup.find(name)
			pair.after = index[name]
		case "unstaged":
			pair.before = index[name]
		}
		if err != nil {
			return nil, errors.New("Cannot read the selected tree.")
		}
		p, pages := blobs.compare(name, pair, q.Kind == "working" || q.Kind == "unstaged", q.Full, deadline)
		if len(pages) > 0 {
			if len(pages) > 1 {
				d.last, d.summary, d.pages = q, p, pages
			}
			if q.Page > len(pages) {
				return nil, errors.New("Diff changed. Reload this file.")
			}
			p.Hunks = pages[max(1, q.Page)-1]
			for _, h := range p.Hunks {
				output += len(h.Text)
			}
		}
		items = append(items, p)
	}
	return M{"items": items}, nil
}
