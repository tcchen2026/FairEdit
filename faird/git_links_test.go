package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func (r *repository) unlink(name string) {
	r.t.Helper()
	if err := os.Remove(filepath.Join(r.dir, name)); err != nil {
		r.t.Fatal(err)
	}
}

func TestGitSymlinkStatus(t *testing.T) {
	r := repo(t)
	r.git("config", "core.symlinks", "true")
	r.put("target.txt", "original")
	r.put("ordinary", "plain")
	makeLink(t, r.dir, "alias", "target.txt")
	makeLink(t, r.dir, "cycle", "cycle")
	makeLink(t, r.dir, "dangling", "missing")
	makeLink(t, r.dir, "external", t.TempDir())
	r.compare()
	data, _ := r.cache.status(r.w)
	links := data["symlinks"].([]string)
	slices.Sort(links)
	if !slices.Equal(links, []string{"alias", "cycle", "dangling", "external"}) {
		t.Fatal("link badges", links)
	}
	r.git("add", "-A")
	r.compare()
	r.git("commit", "-qm", "Initial links")
	r.compare()
	r.put("target.txt", "changed")
	r.compare()
	r.unlink("alias")
	makeLink(t, r.dir, "alias", "another-target.txt")
	r.compare()
	r.git("add", "alias")
	r.compare()
	r.unlink("alias")
	r.put("alias", "another-target.txt")
	r.unlink("ordinary")
	makeLink(t, r.dir, "ordinary", "target.txt")
	r.compare()
	r.git("add", "alias", "ordinary")
	r.compare()
	r.unlink("dangling")
	r.compare()
}

func TestGitLinksAsPlainFiles(t *testing.T) {
	r := repo(t)
	r.git("config", "core.symlinks", "true")
	makeLink(t, r.dir, "link", "absent")
	r.git("add", "link")
	r.git("commit", "-qm", "Track a missing target")
	r.unlink("link")
	r.git("config", "core.symlinks", "false")
	r.put("link", "absent")
	r.compare()
	r.put("link", "other")
	r.compare()
	r.git("config", "core.symlinks", "true")
	r.compare()
}

func TestGitSymlinkParents(t *testing.T) {
	r := repo(t)
	r.put("docs/file", "unchanged")
	r.put("another/file", "unchanged")
	r.git("add", "-A")
	r.git("commit", "-qm", "Track both files")
	if err := os.Rename(filepath.Join(r.dir, "docs"), filepath.Join(r.dir, "previous")); err != nil {
		t.Fatal(err)
	}
	makeLink(t, r.dir, "docs", "another")
	r.compare()
	if err := os.Rename(filepath.Join(r.dir, ".git"), filepath.Join(r.dir, "metadata")); err != nil {
		t.Fatal(err)
	}
	makeLink(t, r.dir, ".git", "metadata")
	data, _ := r.cache.status(r.w)
	if data["available"] != false || data["partial"] != true {
		t.Fatal("followed a link into repository metadata")
	}
}
