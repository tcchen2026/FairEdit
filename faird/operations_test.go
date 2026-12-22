package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestWorkspaceChanges(t *testing.T) {
	root := t.TempDir()
	w := fixture(t, root)
	run := func(op string, a Args) M {
		t.Helper()
		data, err := w.dispatch(op, a)
		if err != nil {
			t.Fatal(op, err)
		}
		return data.(M)
	}
	run("mkdir", Args{Path: "src"})
	run("create", Args{Path: "src/a.txt"})
	put(t, filepath.Join(root, "src/a.txt"), []byte("one"))
	put(t, filepath.Join(root, "other.txt"), []byte("two"))
	v := run("inspectEntry", Args{Path: "src/a.txt"})["version"].(string)
	if _, err := w.dispatch("rename", Args{Path: "src/a.txt", To: "other.txt", Version: v}); err == nil {
		t.Fatal("overwrote file")
	}
	if b, _ := os.ReadFile(filepath.Join(root, "other.txt")); string(b) != "two" {
		t.Fatal("destination changed")
	}
	run("rename", Args{Path: "src/a.txt", To: "b.txt", Version: v})
	if b, _ := os.ReadFile(filepath.Join(root, "b.txt")); string(b) != "one" {
		t.Fatal("wrong contents after move")
	}
	run("create", Args{Path: "src/leaf"})
	v = run("inspectEntry", Args{Path: "src"})["version"].(string)
	run("rename", Args{Path: "src", To: "next", Version: v})
	before := run("inspectEntry", Args{Path: "next", Kind: "delete"})
	if before["count"] != 2 || before["dir"] != true {
		t.Fatal(before)
	}
	put(t, filepath.Join(root, "next/leaf"), []byte("updated after confirmation"))
	if _, err := w.dispatch("delete", Args{Path: "next", Version: before["version"].(string)}); !errors.Is(err, errChanged) {
		t.Fatal("stale delete", err)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "next/leaf")); string(b) != "updated after confirmation" {
		t.Fatal("stale delete removed file")
	}
	next := run("inspectEntry", Args{Path: "next", Kind: "delete"})
	run("delete", Args{Path: "next", Version: next["version"].(string)})
	if _, err := os.Stat(filepath.Join(root, "next")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}

func TestChangeGuards(t *testing.T) {
	base := t.TempDir()
	w := fixture(t, base)
	for _, name := range []string{"", ".", "../outside", "/tmp/absolute", "sub//name", ".git", "sub/.Git/config"} {
		for _, op := range []string{"create", "mkdir", "inspectEntry", "rename", "delete"} {
			if _, err := w.dispatch(op, Args{Path: name}); err == nil {
				t.Errorf("accepted %s %q", op, name)
			}
		}
	}
	put(t, filepath.Join(base, "only"), nil)
	single := fixture(t, filepath.Join(base, "only"))
	for _, op := range []string{"create", "mkdir", "inspectEntry", "rename", "delete"} {
		if _, err := single.dispatch(op, Args{Path: "only"}); err == nil {
			t.Fatal("single-file grant accepted", op)
		}
	}
	if err := os.MkdirAll(filepath.Join(base, "repo/.git"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := w.dispatch("inspectEntry", Args{Path: "repo", Kind: "delete"}); err == nil {
		t.Fatal("deletion through Git metadata")
	}
	if err := os.Symlink(base, filepath.Join(base, "link")); err == nil {
		if _, err = w.dispatch("inspectEntry", Args{Path: "link", Kind: "delete"}); err == nil {
			t.Fatal("followed link")
		}
	}
}

func TestChangesDoNotFollowParentLinks(t *testing.T) {
	base := t.TempDir()
	if err := os.MkdirAll(filepath.Join(base, "actual", "child"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("actual", filepath.Join(base, "alias")); err != nil {
		t.Skip(err)
	}
	put(t, filepath.Join(base, "actual/child/doc"), []byte("unchanged"))
	w := fixture(t, base)
	w.remote = true
	meta, err := w.document(Args{Path: "actual/child/doc"})
	if err != nil {
		t.Fatal(err)
	}
	doc := Args{Path: "alias/child/doc", Version: meta["version"].(string), Encoding: "UTF-8", Text: "edited"}
	for _, op := range []string{"save", "inspectEntry"} {
		if _, err := w.dispatch(op, doc); err == nil {
			t.Fatal("followed parent link", op)
		}
	}
	for _, op := range []string{"create", "mkdir", "uploadBegin"} {
		if _, err := w.dispatch(op, Args{Path: "alias/child/new", Token: "test"}); err == nil {
			t.Fatal("followed parent link", op)
		}
	}
	if got, _ := os.ReadFile(filepath.Join(base, "actual/child/doc")); string(got) != "unchanged" {
		t.Fatal("changed through a parent link")
	}
}

func TestOversizeDeletionHasNoSideEffects(t *testing.T) {
	root := t.TempDir()
	w := fixture(t, root)
	dir := filepath.Join(root, "dir")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < maxDeletion; i++ {
		put(t, filepath.Join(dir, fmt.Sprint(i)), nil)
	}
	if _, _, err := w.deletionPlan("dir"); err == nil {
		t.Fatal("unbounded delete plan")
	}
	if items, err := os.ReadDir(dir); err != nil || len(items) != maxDeletion {
		t.Fatal("incomplete directory", err)
	}
}
