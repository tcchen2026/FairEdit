package main

import (
	"bytes"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"
)

func searchHits(t *testing.T, w *workspace, args Args) []M {
	t.Helper()
	if err := w.prepareSearch(args).start(); err != nil {
		t.Fatal(err)
	}
	var hits []M
	timeout := time.After(4 * time.Second)
	for {
		select {
		case msg := <-w.output:
			if msg["event"] != "search" {
				continue
			}
			b := msg["data"].(M)
			hits = append(hits, b["items"].([]M)...)
			if b["done"] == true {
				sort.SliceStable(hits, func(i, j int) bool { return hits[i]["path"].(string) < hits[j]["path"].(string) })
				return hits
			}
		case <-timeout:
			t.Fatal("search timed out")
		}
	}
}

func TestRawSearch(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	put(t, filepath.Join(dir, "example"), []byte("\xef\xbb\xbfMiXeD [\r\n\U0001f310\U0001f310 Mixed\rend mixed\n\u4f60ABC\u597d\n\u00c4"))
	put(t, filepath.Join(dir, "legacy"), []byte{0xc4, 0xe3, 'M', 'I', 'X', 'E', 'D'})
	raw := searchHits(t, w, Args{Query: "mixed"})
	if len(raw) != 4 {
		t.Fatal(raw)
	}
	for i, want := range []struct{ line, col, off int }{{1, 1, 3}, {2, 6, 21}, {3, 5, 31}, {1, 3, 2}} {
		if raw[i]["line"] != want.line || raw[i]["column"] != want.col || raw[i]["offset"] != int64(want.off) {
			t.Errorf("unexpected hit %v, want %v", raw[i], want)
		}
	}
	for query, expected := range map[string]int{"\u4f60abc\u597d": 1, "\u00e4": 0, "{": 0, "[": 1, "\u00c4": 1} {
		if got := searchHits(t, w, Args{Query: query}); len(got) != expected {
			t.Errorf("%q: %v", query, got)
		}
	}
	if got := searchHits(t, w, Args{Query: "mixed", CaseSensitive: true}); len(got) != 1 {
		t.Fatal(got)
	}
	if got := searchHits(t, w, Args{Query: "4D 49 58", Hex: true}); len(got) != 1 || got[0]["path"] != "legacy" {
		t.Fatal(got)
	}
}

func TestLiteralBoundaries(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	for _, n := range []int{scanBlock - 1, scanBlock - 2, scanBlock - 9, scanBlock, scanBlock + 1, 2*scanBlock - 3} {
		put(t, filepath.Join(dir, "big"), []byte(strings.Repeat("x", n)+"FiNdMe"+strings.Repeat("z", scanBlock)+"FiNdMe\r\nsecond findme\n"))
		hits := searchHits(t, w, Args{Query: "findme"})
		if len(hits) != 2 || hits[0]["offset"] != int64(n) || hits[1]["line"] != 2 || hits[1]["column"] != 8 {
			t.Fatalf("edge %d: %v", n, hits)
		}
	}
	for _, eol := range []string{"\r", "\n", "\r\n"} {
		data := strings.Repeat("normal byte sequence"+eol, 24000) + "hit" + eol
		put(t, filepath.Join(dir, "big"), []byte(data))
		hits := searchHits(t, w, Args{Query: "hit"})
		if len(hits) != 1 || hits[0]["line"] != 24001 || hits[0]["column"] != 1 {
			t.Fatalf("endings %q: %v", eol, hits)
		}
	}
}

func TestSearchPolicy(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	names := []string{".git/config", "src/.git/HEAD", "other/.Git/index", ".gitignore", "src/example.txt", "photo.JPG", "sample.zip", "nested.png", "script.ts", "icon.svg", "extless", "huge"}
	for _, name := range names {
		p := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		put(t, p, []byte("needle"))
	}
	if err := os.Truncate(filepath.Join(dir, "huge"), maxSearchFile+1); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "extless")
	put(t, bin, []byte("\xff\xd8\xffneedle"))
	for _, regex := range []bool{false, true} {
		hits := searchHits(t, w, Args{Query: "needle", Regex: regex})
		var got []string
		for _, h := range hits {
			got = append(got, h["path"].(string))
		}
		if !reflect.DeepEqual(got, []string{".gitignore", "icon.svg", "script.ts", "src/example.txt"}) {
			t.Fatal(got)
		}
	}
	if len(w.skips.entries) != 1 {
		t.Fatal(w.skips.entries)
	}
	if got := searchHits(t, w, Args{Kind: "name", Query: ".Git"}); len(got) != 1 || got[0]["path"] != ".gitignore" {
		t.Fatal(got)
	}
	if got := searchHits(t, w, Args{Kind: "name", Query: "jpg"}); len(got) != 1 {
		t.Fatal(got)
	}
	metadata := fixture(t, filepath.Join(dir, ".git"))
	if err := metadata.prepareSearch(Args{Query: "needle"}).start(); err == nil {
		t.Fatal("search of Git metadata allowed")
	}
	replacement := filepath.Join(dir, "changed")
	put(t, replacement, []byte("newneedle"))
	if err := os.Rename(replacement, bin); err != nil {
		t.Fatal(err)
	}
	if got := searchHits(t, w, Args{Query: "newneedle"}); len(got) != 1 {
		t.Fatal(got)
	}
}

func TestSkipCacheBound(t *testing.T) {
	var c skipCache
	st, err := os.Stat(".")
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2*skipCapacity; i++ {
		c.remember(fmt.Sprint(i), st)
	}
	if len(c.entries) != skipCapacity || len(c.order) != skipCapacity || c.contains("0", st) || !c.contains(fmt.Sprint(skipCapacity+1), st) {
		t.Fatal("cache exceeded capacity or evicted recent entry")
	}
	c.clear()
	if len(c.entries) != 0 {
		t.Fatal("cache reset failed")
	}
}

func TestByteMatcherAgainstFoldedCopy(t *testing.T) {
	r := rand.New(rand.NewSource(23))
	alphabet := []byte("aaAaaaBBbZz[{\\|^~_01/.\xff\x81")
	makeData := func(n int) []byte {
		b := make([]byte, n)
		for i := range b {
			b[i] = alphabet[r.Intn(len(alphabet))]
		}
		return b
	}
	fold := func(b []byte) []byte {
		out := bytes.Clone(b)
		for i, c := range out {
			if c >= 'A' && c <= 'Z' {
				out[i] = c + 32
			}
		}
		return out
	}
	for i := 0; i < 5000; i++ {
		b, q := makeData(r.Intn(400)), makeData(r.Intn(40)+1)
		if i%2 == 0 && len(q) <= len(b) {
			copy(b[r.Intn(len(b)-len(q)+1):], q)
		}
		got := compileBytes(q, false).index(b)
		if want := bytes.Index(fold(b), fold(q)); got != want {
			t.Fatalf("%q in %q: %d != %d", q, b, got, want)
		}
	}
	b := bytes.Repeat([]byte{'a'}, scanBlock)
	q := bytes.Repeat([]byte{'A'}, 1000)
	q[len(q)-2] = 'b'
	copy(b[len(b)-len(q):], q)
	if got := compileBytes(q, false).index(b); got != len(b)-len(q) {
		t.Fatal(got)
	}
}
