package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestUploadPublishesOnlyCompleteFiles(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	input := bytes.Repeat([]byte{0, 255, 1}, uploadChunk)
	start := Args{Token: "upload", Path: "data.bin", Total: int64(len(input))}
	if _, err := w.dispatch("uploadBegin", start); err == nil {
		t.Fatal("local backend accepted remote upload")
	}
	w.remote = true
	call := func(op string, a Args) {
		t.Helper()
		if _, err := w.dispatch(op, a); err != nil {
			t.Fatal(err)
		}
	}
	call("uploadBegin", start)
	for offset := 0; offset < len(input); offset += uploadChunk {
		if _, err := os.Stat(filepath.Join(dir, start.Path)); !os.IsNotExist(err) {
			t.Fatal("partial file is visible")
		}
		call("uploadWrite", Args{Token: start.Token, Offset: int64(offset), Bytes: input[offset : offset+uploadChunk]})
	}
	call("uploadFinish", Args{Token: start.Token})
	data, err := os.ReadFile(filepath.Join(dir, start.Path))
	if err != nil || !bytes.Equal(data, input) {
		t.Fatal("binary upload corrupted", err)
	}
	if _, err := w.dispatch("uploadBegin", start); err == nil {
		t.Fatal("opened existing file for replacement")
	}
	call("uploadBegin", Args{Path: "empty", Token: "zero"})
	call("uploadFinish", Args{Token: "zero"})
	if names, _ := os.ReadDir(dir); len(names) != 2 {
		t.Fatal(names)
	}
}

func TestUploadCleanupAndConflicts(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	w.remote = true
	start := Args{Token: "one", Path: "test", Total: 1}
	fail := func(op string, a Args) {
		t.Helper()
		if _, err := w.dispatch(op, a); err == nil {
			t.Fatal("unexpected success", op, a.Path)
		}
	}
	begin := func() {
		t.Helper()
		if _, err := w.dispatch("uploadBegin", start); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{"../escape", "/absolute", ".git/file", ".", "dir/../../file"} {
		fail("uploadBegin", Args{Token: "one", Path: path})
	}
	begin()
	fail("uploadWrite", Args{Token: "other", Bytes: []byte("x")})
	fail("uploadBegin", start)
	fail("uploadWrite", Args{Token: "one", Offset: 1, Bytes: []byte("x")})
	begin()
	fail("uploadFinish", start)
	begin()
	if _, err := w.dispatch("uploadCancel", start); err != nil {
		t.Fatal(err)
	}
	if names, _ := os.ReadDir(dir); len(names) != 0 {
		t.Fatal("temporary files leaked", names)
	}
	begin()
	if _, err := w.dispatch("uploadWrite", Args{Token: "one", Bytes: []byte("a")}); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, start.Path)
	put(t, dest, []byte("existing"))
	fail("uploadFinish", start)
	if data, _ := os.ReadFile(dest); string(data) != "existing" {
		t.Fatal("overwrote a competing file")
	}
	start.Path = "disconnect"
	begin()
	w.uploads.close()
	if names, _ := os.ReadDir(dir); len(names) != 1 {
		t.Fatal("incomplete upload after disconnect", names)
	}
}
