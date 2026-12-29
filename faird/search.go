package main

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const searchBuffer = sampleSize + (64 << 10) + 4

// Split raw bytes so that hit offsets refer to the original file. A UTF-16
// code unit containing a 0x0a byte is not necessarily a line feed.
func lineSplit(enc string) (bufio.SplitFunc, *int) {
	unit, low := 1, 0
	if strings.HasPrefix(enc, "UTF-16") {
		unit = 2
		if enc == "UTF-16BE" {
			low = 1
		}
	}
	code := func(data []byte, i int) byte {
		if unit == 2 && data[i+1-low] != 0 {
			return 0
		}
		return data[i+low]
	}
	advance := 0
	split := func(data []byte, eof bool) (int, []byte, error) {
		if len(data) == 0 {
			return 0, nil, nil
		}
		for i := 0; i+unit <= len(data); i += unit {
			ch := code(data, i)
			if ch != 13 && ch != 10 {
				continue
			}
			advance = i + unit
			if ch == 13 {
				if advance+unit > len(data) && !eof {
					return 0, nil, nil
				}
				if advance+unit <= len(data) && code(data, advance) == 10 {
					advance += unit
				}
			}
			return advance, data[:i], nil
		}
		if !eof {
			return 0, nil, nil
		}
		advance = len(data)
		return advance, data, nil
	}
	return split, &advance
}

func monacoColumn(b []byte) int {
	column := 1
	for len(b) > 0 {
		r, n := utf8.DecodeRune(b)
		if r >= 0x10000 {
			column++
		}
		column++
		b = b[n:]
	}
	return column
}

func searchText(f *os.File, path string, re *regexp.Regexp, active func() bool, add func(M), buf []byte, encoding string) bool {
	// Reuse one buffer per walk, independent of file count. The dedicated
	// reader handles files and lines beyond the workspace scan budget.
	s, err := f.Stat()
	if err != nil || s.Size() > maxSearchFile {
		return true
	}
	if s.Size() == 0 {
		return false
	}
	head := buf[:min(s.Size(), sampleSize)]
	if _, err = io.ReadFull(f, head); err != nil {
		return true
	}
	g := guess{name: "UTF-8"}
	if encoding == "auto" {
		g = sniff(head, s.Size() > sampleSize)
		if g.name == "Binary" {
			return true
		}
	} else {
		// Default workspace searches never invoke the statistical detector.
		if binarySignature(head) || bytes.IndexByte(head, 0) >= 0 || !validPrefix(head, s.Size() > sampleSize) {
			return true
		}
		if bytes.HasPrefix(head, boms["UTF-8"]) {
			g.bom = len(boms["UTF-8"])
		}
	}
	var source io.Reader = bytes.NewReader(head[g.bom:])
	if s.Size() > sampleSize {
		source = io.MultiReader(source, io.LimitReader(f, s.Size()-sampleSize))
	}
	scanner := bufio.NewScanner(source)
	scanner.Buffer(buf[sampleSize:], len(buf)-sampleSize)
	split, advance := lineSplit(g.name)
	scanner.Split(split)
	off := int64(g.bom)
	for line := 1; active() && scanner.Scan(); line++ {
		raw := scanner.Bytes()
		start := off
		off += int64(*advance)
		text := raw
		if g.name == "UTF-8" && (!utf8.Valid(raw) || bytes.IndexByte(raw, 0) >= 0) {
			return true
		}
		if g.name != "UTF-8" {
			text, err = codecs[g.name].NewDecoder().Bytes(raw)
			if err != nil {
				return true
			}
		}
		m := re.FindIndex(text)
		if m == nil {
			continue
		}
		prefix := text[:m[0]]
		col := monacoColumn(prefix)
		if g.name != "UTF-8" {
			prefix, err = codecs[g.name].NewEncoder().Bytes(prefix)
			if err != nil || !bytes.HasPrefix(raw, prefix) {
				return true
			}
		}
		left, right := max(0, m[0]-50), min(len(text), m[0]+180)
		for left < m[0] && !utf8.RuneStart(text[left]) {
			left++
		}
		for right < len(text) && right > m[0] && !utf8.RuneStart(text[right]) {
			right--
		}
		add(M{"path": path, "line": line, "column": col, "offset": start + int64(len(prefix)), "text": strings.TrimSpace(string(text[left:right]))})
	}
	return scanner.Err() != nil
}

func (w *workspace) findInFile(a Args) (any, error) {
	f, st, err := w.fileInfo(a)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	limit, err := a.readLimit(st)
	if err != nil {
		return nil, err
	}
	if len(a.Query) == 0 || len(a.Query) > 4096 {
		return nil, errors.New("invalid search length")
	}
	pattern := []byte(a.Query)
	if a.Hex {
		pattern, err = hex.DecodeString(strings.Join(strings.Fields(a.Query), ""))
		if err != nil || len(pattern) == 0 {
			return nil, errors.New("Enter hex byte pairs, for example 89 50 4E 47")
		}
	} else if a.Encoding != "" && a.Encoding != "Binary" {
		pattern, err = encode(a.Query, guess{name: a.Encoding})
		if err != nil {
			return nil, err
		}
	}
	off := max(int64(0), a.Offset)
	unit := int64(1)
	if !a.Hex && strings.HasPrefix(a.Encoding, "UTF-16") {
		unit = 2
		if off%unit != 0 {
			off++
		}
	}
	buf := make([]byte, 128<<10)
	until := time.Now().Add(4 * time.Second)
	for off < limit {
		n, err := f.ReadAt(buf[:min(int64(len(buf)), limit-off)], off)
		if err != nil && err != io.EOF {
			return nil, err
		}
		b := buf[:n]
		for start := 0; start < len(b); {
			i := bytes.Index(b[start:], pattern)
			if i < 0 {
				break
			}
			start += i
			if int64(start)%unit == 0 {
				return M{"match": off + int64(start), "length": len(pattern)}, a.checkRead(f, st)
			}
			start++
		}
		if len(b) < len(buf) {
			break
		}
		off += int64(len(b)-len(pattern)) + unit
		if time.Now().After(until) {
			return M{"resume": off}, a.checkRead(f, st)
		}
	}
	return M{"match": -1}, a.checkRead(f, st)
}
