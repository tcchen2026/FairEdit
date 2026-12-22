package main

import (
	"bytes"
	"crypto/sha1"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type repository struct {
	t     *testing.T
	dir   string
	w     *workspace
	cache gitCache
}

func repo(t *testing.T) *repository {
	t.Helper()
	if _, e := exec.LookPath("git"); e != nil {
		t.Skip("Git required as test oracle")
	}
	r := &repository{t: t, dir: t.TempDir()}
	r.git("init", "-q", "-b", "main")
	r.w = fixture(t, r.dir)
	return r
}
func (r *repository) command(args ...string) *exec.Cmd {
	cmd := exec.Command("git", args...)
	cmd.Dir = r.dir
	cmd.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "GIT_OPTIONAL_LOCKS=0", "GIT_AUTHOR_NAME=Tester", "GIT_AUTHOR_EMAIL=t@example.invalid", "GIT_COMMITTER_NAME=Tester", "GIT_COMMITTER_EMAIL=t@example.invalid", "PATH=" + os.Getenv("PATH"), "HOME=" + r.dir}
	return cmd
}
func (r *repository) git(args ...string) string {
	r.t.Helper()
	out, e := r.command(args...).CombinedOutput()
	if e != nil {
		r.t.Fatalf("git %q: %v %s", args, e, out)
	}
	return string(out)
}
func (r *repository) put(name, text string) {
	path := filepath.Join(r.dir, name)
	if e := os.MkdirAll(filepath.Dir(path), 0700); e != nil {
		r.t.Fatal(e)
	}
	put(r.t, path, []byte(text))
}
func (r *repository) compare() {
	r.t.Helper()
	want := map[string]string{}
	raw := r.git("status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z")
	for _, p := range strings.Split(raw, "\x00") {
		if len(p) > 3 {
			want[p[3:]] = p[:2]
		}
	}
	got, _ := r.cache.status(r.w)
	if got["partial"] != false || !reflect.DeepEqual(got["files"], want) {
		r.t.Errorf("git status mismatch\nworker: %v\ngit: %v", got, want)
	}
}

func TestGitStatus(t *testing.T) {
	r := repo(t)
	r.compare()
	r.put(".gitignore", "*.tmp\n!show.tmp\ncache/\n")
	r.put("src/main.go", "package main\n")
	r.put("notes with spaces.txt", "Hello\n")
	r.put("empty", "")
	r.git("add", "-A")
	r.compare()
	r.git("commit", "-qm", "Initial snapshot")
	r.compare()
	r.put("src/main.go", "package foo\n")
	r.git("add", "src/main.go")
	r.put("src/main.go", "package foo\n// changed")
	r.put("cache/a", "ignored")
	r.put("temp.tmp", "ignored")
	r.put("show.tmp", "included")
	r.put("unknown.txt", "untracked")
	r.git("rm", "-q", "empty")
	if err := os.Remove(filepath.Join(r.dir, "notes with spaces.txt")); err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{"2", "3", "4"} {
		r.git("update-index", "--index-version="+v)
		r.compare()
	}
	r.git("commit", "-qm", "Tracked changes")
	r.compare()
	r.git("pack-refs", "--all")
	r.compare()
	r.git("checkout", "--detach", "-q")
	r.compare()
}
func TestGitPack(t *testing.T) {
	r := repo(t)
	for n := 0; n < 12; n++ {
		for i := n * 8; i < n*8+8; i++ {
			r.put(fmt.Sprintf("d/f%03d", i), "text")
		}
		r.git("add", "-A")
		r.git("commit", "-qm", fmt.Sprintf("Add batch %d", n))
	}
	r.git("gc", "--quiet")
	for n := 0; n < 10; n++ {
		r.git("checkout", "-q", "--detach", fmt.Sprintf("main~%d", n))
		r.compare()
	}
}
func TestGitConflicts(t *testing.T) {
	r := repo(t)
	r.put("f", "base\n")
	r.put("keep-left", "base\n")
	r.put("keep-right", "base\n")
	r.git("add", "-A")
	r.git("commit", "-qm", "Base")
	r.git("checkout", "-qb", "topic/left")
	r.put("f", "left\n")
	r.put("keep-left", "left\n")
	r.put("added", "left\n")
	r.git("rm", "keep-right")
	r.git("add", "added")
	r.git("commit", "-qam", "Left")
	r.git("checkout", "-q", "main")
	r.put("f", "right\n")
	r.put("keep-right", "right\n")
	r.put("added", "right\n")
	r.git("rm", "keep-left")
	r.git("add", "added")
	r.git("commit", "-qam", "Right")
	if err := r.command("merge", "topic/left").Run(); err == nil {
		t.Fatal("expected a conflict")
	}
	r.compare()
}
func TestUnsupportedIndex(t *testing.T) {
	for _, padding := range []int{0, 1, 3, 12, 16384} {
		raw := append([]byte("DIRC\x00\x00\x00\x04\x00\x00\x00\x01"), bytes.Repeat([]byte{255}, padding)...)
		sum := sha1.Sum(raw)
		if _, err := parseIndex(append(raw, sum[:]...)); err == nil {
			t.Error("malformed index accepted")
		}
	}
}
