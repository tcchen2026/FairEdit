package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestPickerBoundsPagesAndPrefixes(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	count := pageSize*5 + 5
	for i := 0; i < count; i++ {
		put(t, filepath.Join(dir, fmt.Sprintf("row-%05d", i)), nil)
	}
	put(t, filepath.Join(dir, ".hidden"), nil)
	if err := os.Mkdir(filepath.Join(dir, "child"), 0700); err != nil {
		t.Fatal(err)
	}
	var p remotePicker
	defer p.close()
	get := func(a Args) M {
		t.Helper()
		msg, err := p.list(a)
		if err != nil {
			t.Fatal(err)
		}
		if len(msg["entries"].([]entry)) > pageSize {
			t.Fatal("oversize page")
		}
		return msg
	}
	first := get(Args{Path: "~", Query: "absent"})
	if first["dir"] != dir || first["cursor"] == "" || len(first["entries"].([]entry)) != 0 {
		t.Fatal("prefix search scanned the whole directory")
	}
	if _, err := p.list(Args{Path: dir, Cursor: first["cursor"].(string), Query: "different"}); err == nil {
		t.Fatal("prefix changed on continuation")
	}
	p.cursor.used = time.Now().Add(-cursorLifetime)
	if _, err := p.list(Args{Path: dir, Cursor: first["cursor"].(string), Query: "absent"}); err == nil {
		t.Fatal("old cursor accepted")
	}
	for _, hidden := range []bool{false, true} {
		args := Args{Path: "~", Hidden: hidden}
		names := map[string]bool{}
		for {
			page := get(args)
			for _, item := range page["entries"].([]entry) {
				if _, found := names[item.Name]; found {
					t.Fatal("duplicate entry")
				}
				names[item.Name] = item.Dir
			}
			args.Path = dir
			args.Cursor = page["cursor"].(string)
			if args.Cursor == "" {
				break
			}
		}
		_, found := names[".hidden"]
		if !names["child"] || found != hidden {
			t.Fatal("wrong directory entries")
		}
		delete(names, ".hidden")
		if len(names) != count+1 || p.cursor != nil {
			t.Fatal("incomplete listing")
		}
	}
	if got := get(Args{Path: "~", Query: "."})["entries"].([]entry); len(got) != 1 || got[0].Name != ".hidden" {
		t.Fatal("explicit dot-prefix failed")
	}
	if got := get(Args{Path: "~/row-00001"}); got["file"] != "row-00001" || got["dir"] != dir {
		t.Fatal("file path not recognized")
	}
}

func TestPickerLinkRows(t *testing.T) {
	dir, _ := linkFixture(t)
	var picker remotePicker
	defer picker.close()
	page, err := picker.list(Args{Path: dir})
	if err != nil {
		t.Fatal(err)
	}
	checkLinkRows(t, page)
	for _, name := range []string{"linked-file", "linked-dir", "linked-dir/sub", "real/sub/again", "loop", "outside/private.txt"} {
		if _, err := picker.list(Args{Path: filepath.Join(dir, name)}); err == nil {
			t.Fatal("browsed link", name)
		}
	}
}

func TestLinkHeavyDirectory(t *testing.T) {
	total := 5*pageSize + 1
	if value := os.Getenv("FAIREDIT_TEST_LINKS"); value != "" {
		n, err := strconv.Atoi(value)
		if err != nil || n < total || n > 1_000_000 {
			t.Fatal("Set FAIREDIT_TEST_LINKS to a number between 1281 and 1000000.")
		}
		total = n
	}
	dir := t.TempDir()
	w := fixture(t, dir)
	put(t, filepath.Join(dir, "doc.txt"), []byte("needle"))
	for i := range total {
		makeLink(t, dir, "item-"+strconv.Itoa(i), [...]string{".", "missing", "doc.txt"}[i%3])
	}

	var picker remotePicker
	defer picker.close()
	start := time.Now()
	page, err := w.list(Args{Path: "."})
	first := time.Since(start)
	if err != nil || len(page["entries"].([]entry)) != pageSize || page["cursor"] == "" {
		t.Fatalf("invalid first workspace page: %v", err)
	}
	w.release(page["cursor"].(string))
	start = time.Now()
	page, err = picker.list(Args{Path: dir, Query: "never-matches"})
	sparse := time.Since(start)
	if err != nil || len(page["entries"].([]entry)) != 0 || page["cursor"] == "" {
		t.Fatalf("sparse prefix consumed the full folder: %v", err)
	}
	a := Args{Path: dir}
	count, pages := 0, 0
	for {
		page, err = picker.list(a)
		if err != nil {
			t.Fatal(err)
		}
		pages++
		entries := page["entries"].([]entry)
		if len(entries) > pageSize {
			t.Fatal("oversized page")
		}
		for _, item := range entries {
			if item.Name == "doc.txt" {
				continue
			}
			if !item.Blocked || !item.Symlink || item.Dir {
				t.Fatal("unmarked link", item.Name)
			}
			count++
		}
		a.Cursor = page["cursor"].(string)
		if a.Cursor == "" {
			break
		}
	}
	if count != total || len(w.cursors) != 0 || picker.cursor != nil {
		t.Fatal("incorrect listing or leaked cursor", count)
	}
	start = time.Now()
	hits := searchHits(t, w, Args{Query: "needle"})
	if len(hits) != 1 || hits[0]["path"] != "doc.txt" {
		t.Fatal("search included a link")
	}
	t.Logf("%d links, descriptor budget %d, %d pages, first workspace page %v, sparse picker page %v, search %v", total, descriptorBudget(), pages, first, sparse, time.Since(start))
}

func TestBrowseBeforeAttachment(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	var in, out bytes.Buffer
	for i, q := range []request{
		{ID: 1, Op: "browse", Args: Args{Protocol: protocolVersion, Path: "~/missing"}},
		{ID: 2, Op: "browse", Args: Args{Protocol: protocolVersion, Path: "~"}},
		{ID: 3, Op: "attach", Args: Args{Protocol: protocolVersion, Path: "~"}},
		{ID: 4, Op: "ping"},
	} {
		if err := writeFrame(&in, q); err != nil {
			t.Fatal(i, err)
		}
	}
	q, err := selectRemote(&in, &out)
	if err != nil || q.Op != "attach" || q.ID != 3 {
		t.Fatal(q, err)
	}
	if err := readFrame(&in, &q); err != nil || q.ID != 4 {
		t.Fatal("attach consumed workspace data")
	}
	var a, b M
	if readFrame(&out, &a) != nil || readFrame(&out, &b) != nil || a["error"] == nil || b["data"].(M)["dir"] != dir {
		t.Fatal(a, b)
	}
	// Ending the input while the picker is open must not start a daemon.
	if err := writeFrame(&in, request{ID: 1, Op: "browse", Args: Args{Protocol: protocolVersion}}); err != nil {
		t.Fatal(err)
	}
	if err := bridge(&in, &out); err != io.EOF {
		t.Fatal(err)
	}
	if names, err := os.ReadDir(dir); err != nil || len(names) != 0 {
		t.Fatal("picker wrote to home")
	}
}

func TestHomeOnlyDoesNotReadTheDirectory(t *testing.T) {
	home := filepath.Join(t.TempDir(), "not-mounted")
	t.Setenv("HOME", home)
	var picker remotePicker
	page, err := picker.list(Args{Path: "~", HomeOnly: true})
	if err != nil || page["dir"] != home || len(page["entries"].([]entry)) != 0 || picker.cursor != nil {
		t.Fatal(page, err)
	}
}
