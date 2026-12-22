package main

import (
	"bytes"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestSearchPositions(t *testing.T) {
	dir := t.TempDir()
	prefix := "\u4f60\u597d\u4e16\u754c\uff0c\u6587\u4ef6\u7f16\u7801\u6d4b\u8bd5\u3002"
	for _, name := range []string{"UTF-8", "UTF-16LE", "UTF-16BE", "GB18030"} {
		t.Run(name, func(t *testing.T) {
			start := strings.Repeat(prefix, 30) + "\r\n"
			before := "\u010a\U0001f310"
			if name == "GB18030" {
				before = "\u4f60\u597dA"
			}
			g := guess{name: name, bom: len(boms[name])}
			raw, err := encode(start+before+"needle\rthird\n", g)
			if err != nil {
				t.Fatal(err)
			}
			expected, _ := encode(start+before, g)
			path := filepath.Join(dir, name)
			put(t, path, raw)
			f, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			var hits []M
			if searchText(f, name, regexp.MustCompile("needle$|^third$"), func() bool { return true }, func(h M) { hits = append(hits, h) }, make([]byte, searchBuffer), "auto") {
				t.Fatal("incomplete search")
			}
			if len(hits) != 2 || hits[0]["line"] != 2 || hits[0]["column"] != 4 || hits[0]["offset"] != int64(len(expected)) || hits[1]["line"] != 3 {
				t.Fatal(hits)
			}
		})
	}
}

func TestByteSearch(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	raw := append(bytes.Repeat([]byte("A"), (128<<10)-1), 0, 1, 2, 3)
	put(t, filepath.Join(dir, "bytes"), raw)
	hit, e := w.findInFile(Args{Path: "bytes", Hex: true, Query: "00 01 02 03"})
	if e != nil || hit.(M)["match"] != int64(len(raw)-4) {
		t.Fatal(hit, e)
	}
	if _, e := w.findInFile(Args{Path: "bytes", Hex: true, Query: "xyz"}); e == nil {
		t.Fatal("invalid hex accepted")
	}
	if _, e := w.findInFile(Args{Path: "bytes", Encoding: "Unknown", Query: "x"}); e == nil {
		t.Fatal("invalid encoding accepted")
	}
}

func TestSearchLargeAndBinary(t *testing.T) {
	for _, body := range [][]byte{[]byte("\x89PNG\r\n\x1a\nfind me"), bytes.Repeat([]byte("z"), 128<<10)} {
		path := filepath.Join(t.TempDir(), "file")
		put(t, path, body)
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		partial := searchText(f, path, regexp.MustCompile("find me"), func() bool { return true }, func(M) { found = true }, make([]byte, searchBuffer), "auto")
		f.Close()
		if !partial || found {
			t.Fatal("expected a skipped file")
		}
	}
}

func TestRegexSearchDefaultsToUTF8(t *testing.T) {
	dir := t.TempDir()
	// All three files contain an ASCII token, but only one is UTF-8.
	source := "token " + strings.Repeat("\u4f60\u597d\u4e16\u754c\uff0c\u6587\u4ef6\u7f16\u7801\u6d4b\u8bd5\u3002", 20)
	for _, name := range []string{"UTF-8", "UTF-16BE", "GB18030"} {
		g := guess{name: name, bom: len(boms[name])}
		raw, err := encode(source, g)
		if err != nil {
			t.Fatal(err)
		}
		put(t, filepath.Join(dir, name), raw)
	}
	w := fixture(t, dir)
	for _, encoding := range []string{"", "UTF-8", "auto"} {
		if err := w.prepareSearch(Args{Query: "token", Encoding: encoding, Regex: true}).start(); err != nil {
			t.Fatal(err)
		}
		hits := []M{}
		for {
			batch := (<-w.output)["data"].(M)
			hits = append(hits, batch["items"].([]M)...)
			if batch["done"] == true {
				break
			}
		}
		if encoding == "auto" {
			if len(hits) != 3 {
				t.Fatalf("automatic detection missed a file: %v", hits)
			}
		} else if len(hits) != 1 || hits[0]["path"] != "UTF-8" || hits[0]["offset"] != int64(3) || hits[0]["column"] != 1 {
			t.Fatalf("expected only the UTF-8 file with BOM for %q: %v", encoding, hits)
		}
	}
}

func TestFindUTF16(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	put(t, filepath.Join(dir, "file"), []byte{0x00, 0x41, 0x00, 0x42, 0x41, 0x00})
	hit, e := w.findInFile(Args{Path: "file", Encoding: "UTF-16LE", Query: "A", Offset: 1})
	if e != nil || hit.(M)["match"] != int64(4) || hit.(M)["length"] != 2 {
		t.Fatal(hit, e)
	}
}

func TestASCIIRegexCase(t *testing.T) {
	for _, tc := range []struct{ query, match, miss string }{
		{"^scope[0-9]+$", "ScOpe91", "scopeX"},
		{"^[A-Z]+$", "aBcD", "\u00c4"},
		{"^[^ab]$", "X", "B"},
		{"^k$", "K", "\u212a"},
		{"^s$", "S", "\u017f"},
		{"^\u00e4$", "\u00e4", "\u00c4"},
		{"^(foo|bar)\\.[ch]$", "BaR.C", "Baz.C"},
	} {
		re, err := compileRegex(tc.query, false)
		if err != nil || !re.MatchString(tc.match) || re.MatchString(tc.miss) {
			t.Errorf("%v compiled as %v: %v", tc, re, err)
		}
	}
}

func TestSearchCancellationBeforeStart(t *testing.T) {
	w := fixture(t, t.TempDir())
	first := w.prepareSearch(Args{Token: "1", Query: "abandoned", Regex: true})
	w.cancelSearch("1")
	if err := first.start(); err != nil || first.active() || first.matches != nil {
		t.Fatal("cancelled search acquired workers", err)
	}
	old := w.prepareSearch(Args{Token: "2", Query: "older"})
	current := w.prepareSearch(Args{Token: "3", Query: "current"})
	if err := old.start(); err != nil || old.active() || old.matches != nil {
		t.Fatal("delayed startup replaced a newer search", err)
	}
	w.cancelSearch("2")
	if !current.active() {
		t.Fatal("stale cancellation stopped the current search")
	}
	w.cancelSearch("3")
	if current.active() {
		t.Fatal("current search survived cancellation")
	}
}

func TestCancelSearchWaitingForWorkers(t *testing.T) {
	w := fixture(t, t.TempDir())
	for range cap(w.searchSlots) {
		w.searchSlots <- struct{}{}
	}
	s := w.prepareSearch(Args{Token: "busy", Query: "needle"})
	done := make(chan error, 1)
	go func() { done <- s.start() }()
	w.cancelSearch("busy")
	if err := <-done; err != nil || s.matches != nil {
		t.Fatal("cancelled search started while workers were busy", err)
	}
}

func TestCancelledSearchReleasesBlockedOutput(t *testing.T) {
	w := fixture(t, t.TempDir())
	for range cap(w.output) {
		w.output <- M{}
	}
	s := w.prepareSearch(Args{Token: "blocked", Query: "not found"})
	if err := s.start(); err != nil {
		t.Fatal(err)
	}
	w.cancelSearch("blocked")
	// The output queue stays full. A released search slot must still be reusable.
	for range cap(w.searchSlots) {
		select {
		case w.searchSlots <- struct{}{}:
		case <-time.After(2 * time.Second):
			t.Fatal("cancelled search is waiting on a full output queue")
		}
	}
}
