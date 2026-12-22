package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func makeLink(t *testing.T, root, name, target string) {
	t.Helper()
	if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
		if runtime.GOOS == "windows" {
			t.Skip("The test account cannot create symbolic links.", err)
		}
		t.Fatal(err)
	}
}

func linkFixture(t *testing.T) (string, *workspace) {
	t.Helper()
	base := t.TempDir()
	other := t.TempDir()
	if err := os.MkdirAll(filepath.Join(base, "real/sub"), 0700); err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(base, "real/sub/doc.txt"), []byte("needle"))
	put(t, filepath.Join(other, "private.txt"), []byte("needle"))
	for name, target := range map[string]string{
		"linked-file":    "real/sub/doc.txt",
		"linked-dir":     "real",
		"dangling":       "missing",
		"outside":        other,
		"loop":           "loop",
		"a":              "b",
		"b":              "a",
		"real/sub/again": "../..",
	} {
		makeLink(t, base, name, target)
	}
	return base, fixture(t, base)
}

func checkLinkRows(t *testing.T, page M) {
	t.Helper()
	seen := map[string]entry{}
	for _, item := range page["entries"].([]entry) {
		seen[item.Name] = item
	}
	if item := seen["real"]; !item.Dir || item.Symlink || item.Blocked {
		t.Fatal("ordinary directory", item)
	}
	for _, name := range []string{"linked-dir", "linked-file", "dangling", "outside", "loop", "a", "b"} {
		if item := seen[name]; !item.Symlink || item.Dir || !item.Blocked {
			t.Fatal("incorrect link classification", name, item)
		}
	}
}

func TestLinkRows(t *testing.T) {
	_, w := linkFixture(t)
	page, err := w.list(Args{Path: "."})
	if err != nil {
		t.Fatal(err)
	}
	checkLinkRows(t, page)
}

func TestSearchSkipsLinksWithoutDuplicatingTargets(t *testing.T) {
	_, w := linkFixture(t)
	for _, a := range []Args{
		{Query: "needle"},
		{Query: "needle", Regex: true},
		{Query: "6e 65 65 64 6c 65", Hex: true},
		{Query: "doc.txt", Kind: "name"},
	} {
		hits := searchHits(t, w, a)
		if len(hits) != 1 || hits[0]["path"] != "real/sub/doc.txt" {
			t.Fatalf("wrong link handling for %q: %v", a.Query, hits)
		}
	}
	if hits := searchHits(t, w, Args{Kind: "name", Query: "linked-"}); len(hits) != 0 {
		t.Fatal("name search returned a blocked link", hits)
	}
}

func TestLinksAreNotWorkspacePaths(t *testing.T) {
	_, w := linkFixture(t)
	for _, name := range []string{"linked-file", "linked-dir/sub/doc.txt", "real/sub/again/real/sub/doc.txt", "dangling", "outside/private.txt", "loop", "a"} {
		for _, op := range []string{"open", "stat", "read", "previewImage", "findInFile", "inspectEntry"} {
			if _, err := w.dispatch(op, Args{Path: name, Query: "needle", Length: 42}); err == nil {
				t.Fatalf("%s followed %q", op, name)
			}
		}
	}
	blocked := []string{"linked-dir", "linked-dir/sub", "outside", "loop", "real/sub/again"}
	for _, name := range blocked {
		if _, err := w.list(Args{Path: name}); err == nil {
			t.Fatal("listed link", name)
		}
	}
	w.watches = newWatchSet(w)
	if manual := w.watches.set(blocked, 1); len(manual) != len(blocked) {
		t.Fatal("subscribed to linked directory", manual)
	}
	if _, err := w.changeEntry("inspectEntry", Args{Path: "real", Kind: "delete"}); err == nil {
		t.Fatal("delete plan traversed a link")
	}
}

func TestSearchFolderStaysPinnedAcrossReplacement(t *testing.T) {
	base, w := linkFixture(t)
	const name = "real/sub/doc.txt"
	var dir searchFolder
	defer dir.close()
	f, _, _ := dir.file(w, name, false)
	if f == nil {
		t.Fatal("initial file missing")
	}
	f.Close()
	if err := os.Rename(filepath.Join(base, "real"), filepath.Join(base, "previous")); err != nil {
		if runtime.GOOS == "windows" {
			t.Skip(err)
		}
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(base, "replacement/sub"), 0700); err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(base, "replacement/sub/doc.txt"), []byte("other content"))
	makeLink(t, base, "real", "replacement")
	if _, _, err := w.fileInfo(Args{Path: name}); err == nil {
		t.Fatal("new lookup used a substituted parent")
	}
	f, _, _ = dir.file(w, name, false)
	if f == nil {
		t.Fatal("worker lost its pinned directory")
	}
	data, err := readRange(f, 0, 64)
	f.Close()
	if err != nil || string(data) != "needle" {
		t.Fatal("worker read a replacement", string(data), err)
	}
	dir.close()
	if f, _, _ := dir.file(w, name, false); f != nil {
		f.Close()
		t.Fatal("worker followed a symlink when reacquiring a directory")
	}
}
