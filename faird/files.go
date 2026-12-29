package main

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

var conflict = errors.New("File changed on disk. Reopen it before saving. Your edits are still here.")

const remoteEditLimit = 256 << 10

// Only inspect the sample already used for text detection. A single timestamp
// in a document is weak evidence, so require several log records.
var logPrefix = regexp.MustCompile(`(?i)^(?:\[|\{\s*"(?:@?timestamp|time|ts|level|severity)"\s*:\s*")?(?:` +
	`\d{4}[-/]\d\d[-/]\d\d[ T]\d\d:\d\d:\d\d|` +
	`(?:trace|debug|info|notice|warn(?:ing)?|error|fatal|critical)\b|` +
	`(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +\d{1,2} \d\d:\d\d:\d\d\b)`)

func logSample(head []byte, g guess) bool {
	text, _ := decode(head, g)
	matches := 0
	for _, line := range strings.SplitN(text, "\n", 6) {
		if logPrefix.MatchString(strings.TrimSpace(line)) {
			matches++
		}
	}
	return matches >= 3
}

// Editors already have the entire (bounded) source. Its digest distinguishes
// same-length writes that land in one filesystem timestamp tick.
func editVersion(s os.FileInfo, data []byte) string {
	return fmt.Sprintf("%s:%x", version(s), sha256.Sum256(data))
}

func (w *workspace) fileInfo(a Args) (*os.File, os.FileInfo, error) {
	f, err := w.open(a.Path, false)
	if err != nil {
		return nil, nil, err
	}
	s, err := f.Stat()
	metadata, _, _ := strings.Cut(a.Version, ":")
	if err == nil && a.Version != "" && version(s) != metadata {
		err = conflict
	}
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	return f, s, nil
}

func (w *workspace) stat(a Args) (M, error) {
	f, s, err := w.fileInfo(a)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	v := version(s)
	if a.Kind == "editor" && s.Size() <= editableSize {
		raw, err := readRange(f, 0, s.Size())
		if err != nil {
			return nil, err
		}
		v = editVersion(s, raw)
	}
	return M{"size": fmt.Sprint(s.Size()), "version": v}, nil
}

func readRange(f *os.File, offset, size int64) ([]byte, error) {
	buf := make([]byte, size)
	n, err := f.ReadAt(buf, offset)
	if err != nil && err != io.EOF {
		return nil, err
	}
	return buf[:n], nil
}

func checkVersion(f *os.File, s os.FileInfo) error {
	now, err := f.Stat()
	if err != nil {
		return err
	}
	if version(now) != version(s) {
		return conflict
	}
	return nil
}

func (w *workspace) document(a Args) (M, error) {
	f, s, err := w.fileInfo(a)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	head, err := readRange(f, 0, min(s.Size(), sampleSize))
	if err != nil {
		return nil, err
	}
	g := sniff(head, s.Size() > int64(len(head)))
	if a.Encoding != "" {
		if a.Encoding != "Binary" && codecs[a.Encoding] == nil {
			return nil, errors.New("unsupported encoding")
		}
		if a.Encoding != g.name {
			g = guess{a.Encoding, "Selected manually", 0}
		}
	}
	m := M{"size": fmt.Sprint(s.Size()), "version": version(s), "encoding": g.name, "reason": g.reason, "bom": g.bom, "mode": "viewer", "readonly": true}
	if g.name == "Binary" {
		m["mode"] = "hex"
		if format := raster(head); format != "" && s.Size() <= imageFileLimit {
			m["image"] = format
		}
		m["readOnlyReason"] = "Binary files open in the hex viewer."
		return m, nil
	}
	viewer := func(reason string) (M, error) {
		m["readOnlyReason"] = reason
		// Earlier desktops accept only the original set of reply fields.
		if a.LogHint && logSample(head, g) {
			m["logHint"] = true
		}
		return m, nil
	}
	if w.remote && s.Size() > remoteEditLimit {
		return viewer("Remote files larger than 256 KiB use bounded reads.")
	}
	if s.Size() > editableSize {
		return viewer("Files larger than 2 MiB open in the large file viewer.")
	}
	raw, err := readRange(f, 0, s.Size())
	if err != nil {
		return nil, err
	}
	if err = checkVersion(f, s); err != nil {
		return nil, err
	}
	if int64(len(raw)) != s.Size() || len(raw) < g.bom {
		return nil, conflict
	}
	if overBudget(raw[g.bom:], g.name) {
		return viewer("The line length or line count exceeds the editor limit.")
	}
	text, exact := decode(raw, g)
	if strings.IndexByte(text, 0) >= 0 && a.Encoding == "" {
		m["mode"] = "hex"
		m["encoding"] = "Binary"
		m["bom"] = 0
		m["reason"] = "Null bytes"
		return m, nil
	}
	m["mode"] = "editor"
	m["version"] = editVersion(s, raw)
	m["text"] = text
	m["ending"] = lineEnding(text)
	_, accessErr := checkReplacement(f, s)
	m["readonly"] = !exact || accessErr != nil
	if !exact {
		m["reason"] = "Lossy decoding. Choose a different encoding."
		m["readOnlyReason"] = m["reason"]
	} else if accessErr != nil {
		m["readOnlyReason"] = accessErr.Error()
	}
	return m, nil
}

// Follow End pins a byte count, even for searches while paused. Appends
// beyond that prefix belong to the next update. All other readers, including
// downloads, keep the original before/after version checks.
func (a Args) readLimit(s os.FileInfo) (int64, error) {
	if a.AppendLimit == nil {
		return s.Size(), nil
	}
	if a.Version != "" || *a.AppendLimit < 0 {
		return 0, errors.New("invalid append limit")
	}
	if s.Size() < *a.AppendLimit {
		return 0, errors.New("File shrank. Resume Follow End or reopen the file.")
	}
	return *a.AppendLimit, nil
}

func (a Args) checkRead(f *os.File, s os.FileInfo) error {
	if a.AppendLimit == nil {
		return checkVersion(f, s)
	}
	now, err := f.Stat()
	if err != nil {
		return err
	}
	_, err = a.readLimit(now)
	return err
}

func (w *workspace) window(a Args) (M, error) {
	f, s, err := w.fileInfo(a)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	limit, err := a.readLimit(s)
	if err != nil {
		return nil, err
	}
	off := min(max(int64(0), a.Offset), limit)
	b, err := readRange(f, off, min(int64(min(max(1, a.Length), 256<<10)), limit-off))
	if err != nil {
		return nil, err
	}
	return M{"offset": fmt.Sprint(off), "bytes": b}, a.checkRead(f, s)
}

// Publish a complete temporary file relative to the pinned parent, only
// after checking the selected file again. No truncation on failed saves.
func (w *workspace) save(a Args) (M, error) {
	w.saves.Lock()
	defer w.saves.Unlock()
	select {
	case <-w.done:
		return nil, errors.New("workspace disconnected")
	default:
	}
	if a.Version == "" || codecs[a.Encoding] == nil {
		return nil, errors.New("missing file version or encoding")
	}
	f, s, err := w.fileInfo(a)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if s.Size() > editableSize || w.remote && s.Size() > remoteEditLimit {
		return nil, errors.New("file is read-only")
	}
	attrs, err := checkReplacement(f, s)
	if err != nil {
		return nil, err
	}
	orig, err := readRange(f, 0, s.Size())
	if err != nil {
		return nil, err
	}
	if editVersion(s, orig) != a.Version {
		return nil, conflict
	}
	g := guess{name: a.Encoding}
	if bom := boms[g.name]; len(bom) > 0 && bytes.HasPrefix(orig, bom) {
		g.bom = len(bom)
	}
	originalText, ok := decode(orig, g)
	if !ok || overBudget(orig[g.bom:], g.name) {
		return nil, errors.New("cannot safely rewrite this file")
	}
	switch lineEnding(originalText) {
	case "CR":
		a.Text = strings.ReplaceAll(strings.ReplaceAll(a.Text, "\r\n", "\n"), "\n", "\r")
	case "Mixed":
		if !a.Normalize {
			return nil, errors.New("Confirm line ending normalization before saving.")
		}
	}
	raw, err := encode(a.Text, g)
	if err != nil {
		return nil, err
	}
	if len(raw) > editableSize || w.remote && len(raw) > remoteEditLimit || overBudget(raw[g.bom:], g.name) {
		return nil, errors.New("edit exceeds normal editor limits")
	}
	now, err := w.replaceFile(a.Path, f, s, attrs, orig, raw)
	if err != nil {
		return nil, err
	}
	return M{"version": editVersion(now, raw), "size": fmt.Sprint(now.Size()), "ending": lineEnding(a.Text)}, nil
}

func (w *workspace) openDirForSave(path string) (*os.File, error) {
	if w.only != "" && path == "." {
		return w.root.Open(".")
	}
	return w.open(path, true)
}

func lineEnding(text string) string {
	ending := ""
	for i := 0; i < len(text); i++ {
		var current string
		switch text[i] {
		case '\r':
			current = "CR"
			if i+1 < len(text) && text[i+1] == '\n' {
				i++
				current = "CRLF"
			}
		case '\n':
			current = "LF"
		default:
			continue
		}
		if ending != "" && ending != current {
			return "Mixed"
		}
		ending = current
	}
	return ending
}
