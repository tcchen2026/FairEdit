package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func fixture(t *testing.T, path string) *workspace {
	t.Helper()
	w, err := openWorkspace(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(w.close)
	return w
}

func put(t *testing.T, p string, data []byte) {
	t.Helper()
	if err := os.WriteFile(p, data, 0640); err != nil {
		t.Fatal(err)
	}
}

func TestEncodingModel(t *testing.T) {
	samples := []struct{ name, s string }{
		{"UTF-8", "ASCII and \u20ac"},
		{"UTF-16LE", "Unicode with BOM"},
		{"UTF-16BE", "Unicode with BOM"},
		{"GB18030", "\u4f60\u597d\u4e16\u754c\uff0c\u6587\u4ef6\u7f16\u7801\u6d4b\u8bd5\u3002"},
		{"Big5", "\u4f60\u597d\u4e16\u754c\uff0c\u6587\u4ef6\u7de8\u78bc\u6e2c\u8a66\u3002"},
		{"Shift_JIS", "\u65e5\u672c\u8a9e\u306e\u30c6\u30b9\u30c8\u3067\u3059"},
		{"EUC-KR", "\uc548\ub155\ud558\uc138\uc694"},
	}
	for _, s := range samples {
		t.Run(s.name, func(t *testing.T) {
			g := guess{name: s.name, bom: len(boms[s.name])}
			original := strings.Repeat(s.s+"\r\n", 60)
			raw, err := encode(original, g)
			if err != nil {
				t.Fatal(err)
			}
			actual := sniff(raw, false)
			if actual.name != g.name {
				t.Fatalf("got %v", actual)
			}
			if text, ok := decode(raw, actual); !ok || text != original {
				t.Error("file failed to round-trip")
			}
		})
	}
	for _, test := range []struct {
		want    string
		b       []byte
		partial bool
	}{
		{"UTF-8", nil, false},
		{"UTF-8", append(bytes.Repeat([]byte("a"), sampleSize-1), 0xe2), true},
		{"UTF-16LE", []byte("a\x00b\x00c\x00d\x00"), false},
		{"UTF-16BE", []byte("\x00a\x00b\x00c\x00d"), false},
		{"Binary", bytes.Repeat([]byte{0}, sampleSize), false},
		{"Binary", []byte("\x89PNG\r\n\x1a\n"), false},
		{"Binary", []byte("abc\x01\x02\x03\x00"), false},
		{"GB18030", []byte{0xc4, 0xe3, 0xba, 0xc3}, false},
	} {
		if g := sniff(test.b, test.partial); g.name != test.want {
			t.Errorf("got %v, expected %q", g, test.want)
		}
	}
}
func TestDocuments(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	tests := []struct {
		name string
		data []byte
		mode string
	}{
		{"root", nil, "editor"},
		{"binary", []byte{0x7f, 'E', 'L', 'F'}, "hex"},
		{"exact", bytes.Repeat([]byte("a"), maxLine), "editor"},
		{"long", bytes.Repeat([]byte("a"), maxLine+1), "viewer"},
		{"lines", bytes.Repeat([]byte("\n"), maxLines), "viewer"},
		{"split", append(bytes.Repeat([]byte("a"), maxLine-1), []byte("\u20ac")...), "viewer"},
	}
	for _, tc := range tests {
		put(t, filepath.Join(dir, tc.name), tc.data)
		m, e := w.document(Args{Path: tc.name})
		if e != nil || m["mode"] != tc.mode {
			t.Errorf("%s got %v, %v", tc.name, m["mode"], e)
		}
		if tc.mode != "editor" && (m["text"] != nil || m["readonly"] != true) {
			t.Error("whole document or writable handle returned")
		}
	}
}
func TestReadWindowAt64BitOffset(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "big")
	file, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	const at = 1 << 40
	_, err = file.Write(bytes.Repeat([]byte("log\n"), sampleSize/4))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = file.WriteAt([]byte("End of file."), at); err != nil {
		file.Close()
		t.Skipf("large sparse files unsupported: %v", err)
	}
	file.Close()
	w := fixture(t, dir)
	args := Args{Path: "big", Offset: at, Length: 20}
	m, e := w.document(args)
	if e != nil || m["mode"] != "viewer" || m["text"] != nil {
		t.Fatalf("bad document: %v", e)
	}
	args.Version = m["version"].(string)
	r, e := w.window(args)
	if e != nil || string(r["bytes"].([]byte)) != "End of file." {
		t.Error(r, e)
	}
	put(t, p, []byte("replacement"))
	if _, e = w.window(args); !errors.Is(e, conflict) {
		t.Errorf("expected conflict, got %v", e)
	}
}

func TestLogHintIsOptInAndOnlyForTextViewers(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	w.remote = true
	header := "2026-12-29T10:22:35.123 INFO job started\n[WARN] warning\n2026/12/29 10:22:37 job finished\n"
	large := strings.Repeat("entry\n", remoteEditLimit/6+1)
	for _, tc := range []struct {
		name, content, mode string
		hint                bool
	}{
		{"large.txt", header + large, "viewer", true},
		{"stdout", strings.Repeat("Dec  8 04:09:05 host worker[541]: started\n", 3) + large, "viewer", true},
		{"events.ndjson", strings.Repeat(`{"level":"warn","msg":"retry"}`+"\n", 3) + large, "viewer", true},
		{"records", strings.Repeat(`{"@timestamp":"2026-12-29T04:05:06Z"}`+"\n", 3) + large, "viewer", true},
		{"jobs.jsonl", strings.Repeat(`{"level":5,"time":42}`+"\n", 3) + large, "viewer", false},
		{"small.log", header, "editor", false},
		{"other.txt", "2026-12-29 10:22:35 Document\n" + large, "viewer", false},
		{"binary.log", "\x7fELF" + header + large, "hex", false},
	} {
		put(t, filepath.Join(dir, tc.name), []byte(tc.content))
		for _, request := range []bool{false, true} {
			m, err := w.document(Args{Path: tc.name, LogHint: request})
			_, hint := m["logHint"]
			if err != nil || m["mode"] != tc.mode || hint != (request && tc.hint) || hint && m["logHint"] != true {
				t.Fatalf("%s: mode %v, hint %v, error %v", tc.name, m["mode"], m["logHint"], err)
			}
		}
	}
}

func TestAppendOnlyReadsAndFindUseOnePrefix(t *testing.T) {
	path := filepath.Join(t.TempDir(), "service.log")
	original := strings.Repeat("entry\n", 50000) + "last"
	put(t, path, []byte(original))
	w := fixture(t, path)
	w.remote = true
	doc, err := w.document(Args{Path: "service.log"})
	if err != nil || doc["mode"] != "viewer" {
		t.Fatal(err)
	}
	size := int64(len(original))
	a := Args{Path: "service.log", AppendLimit: &size, Offset: size - 4, Length: 128}
	f, before, err := w.fileInfo(a)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	put(t, path, []byte(original+"-new\n"))
	if err := a.checkRead(f, before); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(checkVersion(f, before), conflict) {
		t.Fatal("ordinary reads still need an unchanged version")
	}
	window, err := w.window(a)
	if err != nil || string(window["bytes"].([]byte)) != "last" {
		t.Fatal("read crossed the old end", err)
	}
	a.Offset, a.Query = 0, "last"
	hit, err := w.findInFile(a)
	if err != nil || hit.(M)["match"] != size-4 {
		t.Fatal(hit, err)
	}
	a.Query = "last-new"
	hit, err = w.findInFile(a)
	if err != nil || hit.(M)["match"] != -1 {
		t.Fatal("search crossed the old end", hit, err)
	}
	strict := Args{Path: a.Path, Version: doc["version"].(string), Query: a.Query}
	if _, err = w.window(strict); !errors.Is(err, conflict) {
		t.Fatal("ordinary read accepted a changed file")
	}
	if _, err = w.findInFile(strict); !errors.Is(err, conflict) {
		t.Fatal("ordinary search accepted a changed file")
	}
	now, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	both := a
	both.Version = version(now)
	if _, err = w.window(both); err == nil {
		t.Fatal("an append limit must not override an explicit version")
	}
	put(t, path, nil)
	if a.checkRead(f, before) == nil {
		t.Fatal("missed a truncation during a read")
	}
	if _, err = w.window(a); err == nil {
		t.Fatal("read accepted a truncated prefix")
	}
	if _, err = w.findInFile(a); err == nil {
		t.Fatal("search accepted a truncated prefix")
	}
	size = 0
	if empty, err := w.window(a); err != nil || len(empty["bytes"].([]byte)) != 0 {
		t.Fatal(empty, err)
	}
	size = -1
	if _, err = w.window(a); err == nil {
		t.Fatal("negative limit accepted")
	}
}

func TestSafeSave(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "edit.txt")
	put(t, p, []byte("\xef\xbb\xbfExample\r\n"))
	w := fixture(t, p)
	doc, err := w.document(Args{Path: "edit.txt"})
	if err != nil {
		t.Fatal(err)
	}
	a := Args{Path: "edit.txt", Version: doc["version"].(string), Encoding: "UTF-8", Text: "Modified \u20ac\r\n"}
	changed, e := w.save(a)
	if e != nil {
		t.Fatal(e)
	}
	b, e := os.ReadFile(p)
	if e != nil || string(b) != "\xef\xbb\xbf"+a.Text {
		t.Error(b, e)
	}
	info, _ := os.Stat(p)
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0640 || editVersion(info, b) != changed["version"] {
		t.Error("mode or revision changed")
	}
	a.Version = changed["version"].(string)
	put(t, p, []byte("written elsewhere"))
	if _, e = w.save(a); !errors.Is(e, conflict) {
		t.Fatal("conflict lost", e)
	}
	b, _ = os.ReadFile(p)
	if string(b) != "written elsewhere" {
		t.Error("clobbered an outside edit")
	}
	if _, e = encode("\U0001f333", guess{name: "Windows-1252"}); e == nil {
		t.Error("lossy encode accepted")
	}
}
func TestBoundedDirectoryAndGrants(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	for i := 0; i < 530; i++ {
		put(t, filepath.Join(dir, fmt.Sprint(i)), nil)
	}
	a := Args{Path: "."}
	seen := map[string]bool{}
	for {
		p, e := w.list(a)
		if e != nil {
			t.Fatal(e)
		}
		batch := p["entries"].([]entry)
		if len(batch) > pageSize {
			t.Fatal("unbounded page")
		}
		for _, it := range batch {
			seen[it.Name] = true
		}
		a.Cursor = p["cursor"].(string)
		if a.Cursor == "" {
			break
		}
	}
	if len(seen) != 530 {
		t.Errorf("got %d files", len(seen))
	}
	if e := os.Symlink("../", filepath.Join(dir, "up")); e != nil && runtime.GOOS != "windows" {
		t.Fatal(e)
	}
	for _, path := range []string{"../", "up", "up/out", "/", "./0"} {
		if _, e := w.open(path, true); e == nil {
			t.Error("unsafe path", path)
		}
	}
	single := fixture(t, filepath.Join(dir, "1"))
	if _, e := single.open("2", false); e == nil {
		t.Fatal("single-file grant opened sibling")
	}
	if _, e := single.dispatch("list", Args{Path: "."}); e == nil {
		t.Fatal("single-file grant allowed list")
	}
}

func TestNestedWorkspacePaths(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0700); err != nil {
		t.Fatal(err)
	}
	w := fixture(t, dir)
	const name = "sub/file.txt"
	if _, err := w.dispatch("create", Args{Path: name}); err != nil {
		t.Fatal(err)
	}
	doc, err := w.document(Args{Path: name})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = w.save(Args{Path: name, Encoding: "UTF-8", Version: doc["version"].(string), Text: "new content"}); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(data) != "new content" {
		t.Fatal("unexpected saved data", err)
	}
	for _, p := range []string{"sub//file.txt", "sub/../file.txt", "../outside", "sub/./file.txt"} {
		if w.allowed(p) {
			t.Errorf("non-canonical path %q", p)
		}
	}
	if runtime.GOOS == "windows" {
		for _, p := range []string{"C:/root", "sub\\file.txt", "sub/NUL", "sub/file.txt:other"} {
			if w.allowed(p) {
				t.Errorf("unsafe Windows path %q", p)
			}
		}
	}
}

func TestAtomicCreationAndReplacement(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	if _, err := w.dispatch("create", Args{Path: "new.txt"}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "new.txt")
	put(t, path, []byte("first\rsecond\r"))
	for _, p := range []string{"new.txt", "../elsewhere", "./new.txt", ""} {
		if _, err := w.dispatch("create", Args{Path: p}); err == nil {
			t.Fatalf("unsafe create %q", p)
		}
	}
	m, err := w.document(Args{Path: "new.txt"})
	if err != nil || m["ending"] != "CR" || m["readonly"] != false {
		t.Fatal(m, err)
	}
	if _, err = w.save(Args{Path: "new.txt", Encoding: "UTF-8", Text: "one\ntwo\n", Version: m["version"].(string)}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(path); string(b) != "one\rtwo\r" {
		t.Fatalf("CR endings changed: %q", b)
	}

	put(t, path, []byte("first\r\nsecond\n"))
	m, err = w.document(Args{Path: "new.txt"})
	if err != nil || m["ending"] != "Mixed" {
		t.Fatal(m, err)
	}
	a := Args{Path: "new.txt", Encoding: "UTF-8", Text: "A\nB\n", Version: m["version"].(string)}
	if _, err = w.save(a); err == nil {
		t.Fatal("mixed line endings silently normalized")
	}
	if b, _ := os.ReadFile(path); string(b) != "first\r\nsecond\n" {
		t.Fatal("failed save changed the source")
	}
	a.Normalize = true
	if _, err = w.save(a); err != nil {
		t.Fatal(err)
	}
	if err = os.Link(path, filepath.Join(dir, "copy")); err != nil {
		t.Fatal(err)
	}
	m, err = w.document(Args{Path: "new.txt"})
	if err != nil || m["readonly"] != true {
		t.Fatal("hard link editable", err)
	}
	a.Version = m["version"].(string)
	if _, err = w.save(a); err == nil {
		t.Fatal("hard link replaced")
	}
}
