//go:build !windows

package main

import (
	"bytes"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestUserAttributes(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	p := filepath.Join(dir, "source")
	put(t, p, []byte("hello"))
	const key = "user.fairedit.test"
	value := []byte("original metadata")
	if err := unix.Setxattr(p, key, value, 0); err != nil {
		t.Skipf("no user xattr support: %v", err)
	}
	m, err := w.document(Args{Path: "source"})
	if err != nil || m["readonly"] != false {
		t.Fatal(m, err)
	}
	if _, err = w.save(Args{Path: "source", Text: "modified", Encoding: "UTF-8", Version: m["version"].(string)}); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, 100)
	n, err := unix.Getxattr(p, key, got)
	if err != nil || !bytes.Equal(got[:n], value) {
		t.Fatalf("attribute mismatch: %v", err)
	}
}
