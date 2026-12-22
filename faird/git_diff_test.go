package main

import (
	"fmt"
	"math/rand"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestDiffScript(t *testing.T) {
	rng := rand.New(rand.NewSource(3))
	lines := func() []string {
		x := make([]string, rng.Intn(28))
		for i := range x {
			x[i] = fmt.Sprint(rng.Intn(5))
		}
		return x
	}
	for n := 0; n < 160; n++ {
		a, b := lines(), lines()
		ops, ok := editScript(a, b, 100, time.Now().Add(time.Second))
		if !ok {
			t.Fatal("short script failed")
		}
		x, y := 0, 0
		for _, op := range ops {
			if op == ' ' && a[x] != b[y] {
				t.Fatal("mismatched context", a, b, string(ops))
			}
			if op != '+' {
				x++
			}
			if op != '-' {
				y++
			}
		}
		if x != len(a) || y != len(b) {
			t.Fatal("incomplete edit script")
		}
	}
	left := "old\n" + strings.Repeat("unchanged\n", 100) + "end\n"
	right := "new\n" + strings.Repeat("unchanged\n", 100) + "end"
	pages, added, removed, coarse := linePatch(patchLines(left), patchLines(right), false, time.Now().Add(time.Second))
	if added != 2 || removed != 2 || coarse || len(pages) != 1 || len(pages[0]) != 2 || pages[0][1].Old != 99 || !strings.HasSuffix(pages[0][1].Text, "+end\n\\\n") {
		t.Fatal(pages, added, removed, coarse)
	}
}

func runPatches(t *testing.T, d *diffWorker, w *workspace, q gitRequest) []filePatch {
	t.Helper()
	q.Op = "gitDiff"
	results, err := d.query(w, q)
	if err != nil {
		t.Fatal(err)
	}
	return results["items"].([]filePatch)
}

func TestGitDiffHistory(t *testing.T) {
	r := repo(t)
	r.put("src/a.go", "package a\n\nvar n = 1\n")
	r.put("removed", "gone\n")
	r.put("identical/note", "unchanged")
	r.git("add", "-A")
	r.git("commit", "-qm", "Initial")
	root := strings.TrimSpace(r.git("rev-parse", "HEAD"))
	r.put("src/a.go", "package a\n\nvar n = 2\n")
	r.put("empty", "")
	r.unlink("removed")
	r.git("add", "-A")
	r.git("commit", "-qm", "Second", "-m", "Message body")
	head := strings.TrimSpace(r.git("rev-parse", "HEAD"))
	r.git("gc", "--quiet")
	var d diffWorker
	files, err := d.query(r.w, gitRequest{Op: "gitCommitFiles", Revision: head})
	if err != nil || files["base"] != root || files["message"] != "Second\n\nMessage body" || files["partial"] != false ||
		!reflect.DeepEqual(files["files"], map[string]string{"src/a.go": "M", "empty": "A", "removed": "D"}) {
		t.Fatal(files, err)
	}
	items := runPatches(t, &d, r.w, gitRequest{Kind: "commit", Revision: head, Paths: []string{"src/a.go", "empty", "removed"}})
	if len(items) != 3 || items[0].Added != 1 || items[0].Removed != 1 || items[0].Hunks[0].Text != " package a\n \n-var n = 1\n+var n = 2\n" ||
		items[1].Before.Mode != "" || items[1].After.Size != "0" || items[2].Removed != 1 {
		t.Fatal(items)
	}
	files, err = d.query(r.w, gitRequest{Op: "gitCommitFiles", Revision: root})
	if err != nil || files["base"] != "" || files["files"].(map[string]string)["src/a.go"] != "A" {
		t.Fatal(files, err)
	}
	r.git("checkout", "-qb", "side", root)
	r.put("side", "branch\n")
	r.git("add", "side")
	r.git("commit", "-qm", "Branch")
	r.git("checkout", "-q", "main")
	r.git("merge", "-q", "--no-ff", "-m", "Merge", "side")
	merge := strings.TrimSpace(r.git("rev-parse", "HEAD"))
	for parent, expected := range []string{"side", "src/a.go"} {
		changes, err := r.w.commitChanges(merge, parent)
		if err != nil || changes.files[expected].after.mode == 0 {
			t.Fatal(parent, changes, err)
		}
	}
}

func TestGitDiffWorktree(t *testing.T) {
	r := repo(t)
	r.put("doc", "one\n")
	r.git("add", "doc")
	r.git("commit", "-qm", "Original")
	head := strings.TrimSpace(r.git("rev-parse", "HEAD"))
	r.put("doc", "two\n")
	r.git("add", "doc")
	r.put("doc", "three\n")
	var d diffWorker
	for kind, want := range map[string]string{"working": "-one\n+three\n", "staged": "-one\n+two\n", "unstaged": "-two\n+three\n"} {
		p := runPatches(t, &d, r.w, gitRequest{Kind: kind, Revision: head, Paths: []string{"doc"}})[0]
		if p.State != "text" || p.Hunks[0].Text != want {
			t.Fatal(kind, p)
		}
	}
	r.put("big", strings.Repeat("a\n", 950))
	r.put("data", "\x00\x01\x02")
	r.put("huge", strings.Repeat("a", editableSize+1))
	q := gitRequest{Kind: "working", Revision: head, Paths: []string{"big", "data", "huge"}}
	items := runPatches(t, &d, r.w, q)
	if items[0].State != "deferred" || items[1].State != "binary" || items[2].State != "large" {
		t.Fatal(items)
	}
	q.Full = true
	q.Paths = []string{"big"}
	first := runPatches(t, &d, r.w, q)[0]
	q.Page = 3
	last := runPatches(t, &d, r.w, q)[0]
	if first.Pages != 3 || first.Added != 950 || last.Hunks[0].New != 801 || strings.Count(last.Hunks[0].Text, "+a\n") != 150 {
		t.Fatal("bad pagination")
	}
	q.Page = 0
	q.Paths = []string{"huge"}
	if p := runPatches(t, &d, r.w, q)[0]; p.State != "large" {
		t.Fatal(p)
	}
	for _, p := range []string{".git/config", "src/.Git/index", "../outside", "."} {
		q.Paths = []string{p}
		if _, err := d.query(r.w, q); err == nil {
			t.Fatal("accepted", p)
		}
	}
}

func TestGitDiffExpansionLimits(t *testing.T) {
	r := repo(t)
	r.put("manual", strings.Repeat("changed line\n", 24000))
	r.put("huge", strings.Repeat("x", editableSize+1))
	r.put("long", strings.Repeat("x", maxLine+1))
	r.git("add", "manual", "huge", "long")
	r.git("commit", "-qm", "Large inputs")
	head := strings.TrimSpace(r.git("rev-parse", "HEAD"))
	paths := []string{"manual", "huge", "long"}
	for _, source := range []string{"working", "loose", "packed"} {
		if source == "packed" {
			r.git("gc", "--quiet")
		}
		kind := "commit"
		if source == "working" {
			kind = "working"
		}
		var d diffWorker
		q := gitRequest{Kind: kind, Revision: head, Paths: paths}
		items := runPatches(t, &d, r.w, q)
		if len(items) != 3 || items[0].State != "deferred" || items[1].State != "large" || items[2].State != "large" {
			t.Fatal(source, items)
		}
		if kind == "commit" {
			q.Full, q.Paths = true, paths[:1]
			if p := runPatches(t, &d, r.w, q)[0]; p.State != "text" || p.Added != 24000 {
				t.Fatal(p.State, p.Added)
			}
		}
	}
}

func TestGitDiffLink(t *testing.T) {
	r := repo(t)
	r.put("target", "This must not be read through a link.")
	makeLink(t, r.dir, "alias", "target")
	p := runPatches(t, &diffWorker{}, r.w, gitRequest{Kind: "working", Paths: []string{"alias"}})[0]
	if p.After.Mode != "120000" || p.Hunks[0].Text != "+target\n\\\n" {
		t.Fatal(p)
	}
}
