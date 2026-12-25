package main

import (
	"bytes"
	"encoding/base64"
	"maps"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestByteHistory(t *testing.T) {
	h := byteHistory{buf: make([]byte, 9)}
	check := func(offset uint64, max int, expected string, end uint64, gap bool) {
		t.Helper()
		buf := make([]byte, max)
		n, through, lost := h.read(offset, buf)
		if through != end || lost != gap || string(buf[:n]) != expected {
			t.Fatalf("from %d: %q, end=%d, gap=%t", offset, buf[:n], through, lost)
		}
	}
	check(0, 5, "", 0, false)
	h.append([]byte("012345"))
	check(1, 3, "123", 4, false)
	h.append([]byte("6789ab"))
	check(0, 5, "34567", 8, true)
	check(3, 10, "3456789ab", 12, false)
	check(8, 9, "89ab", 12, false)
	h.append([]byte("cdefghijklmn"))
	check(12, 11, "fghijklmn", 24, true)
	check(24, 4, "", 24, false)
}

func TestRemoteDocumentBudget(t *testing.T) {
	dir := t.TempDir()
	raw := bytes.Repeat([]byte("example\n"), remoteEditLimit/8)
	put(t, filepath.Join(dir, "large.txt"), append(raw, 'x'))
	w := fixture(t, dir)
	w.remote = true
	doc, err := w.document(Args{Path: "large.txt"})
	if err != nil || doc["mode"] != "viewer" || doc["text"] != nil || doc["readonly"] != true {
		t.Fatal("remote file crossed the edit budget", err)
	}
	window, err := w.window(Args{Path: "large.txt", Offset: 0, Length: 1 << 30})
	if err != nil || len(window["bytes"].([]byte)) != 256<<10 {
		t.Fatal("unbounded read", err)
	}
	put(t, filepath.Join(dir, "small.txt"), raw)
	small, err := w.document(Args{Path: "small.txt"})
	if err != nil || small["mode"] != "editor" || small["text"] != string(raw) {
		t.Fatal("edit budget boundary", err)
	}
	a := Args{Path: "small.txt", Encoding: "UTF-8", Version: small["version"].(string), Text: string(raw) + "x"}
	if _, err := w.save(a); err == nil {
		t.Fatal("remote save grew past the edit budget")
	}
	a.Text = "done"
	if _, err := w.save(a); err != nil {
		t.Fatal(err)
	}
	w.remote = false
	doc, err = w.document(Args{Path: "large.txt"})
	if err != nil || doc["mode"] != "editor" {
		t.Fatal("remote limits leaked into a local workspace", err)
	}
}

type sessionFixture struct {
	*testing.T
	address  string
	dir      string
	id       string
	finished chan error
}

func newSessionFixture(t *testing.T, lease time.Duration) *sessionFixture {
	t.Helper()
	dir := t.TempDir()
	address := filepath.Join(dir, "test.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: address, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	s := &sessionFixture{t, address, dir, strings.Repeat("a", 32), make(chan error, 1)}
	t.Cleanup(func() { listener.Close() })
	go func() { s.finished <- runSession(listener, s.id, lease) }()
	return s
}

func (s *sessionFixture) call(c net.Conn, id uint64, op string, args M) M {
	s.Helper()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	if err := writeFrame(c, M{"id": id, "op": op, "args": args}); err != nil {
		s.Fatal(err)
	}
	var ret M
	if err := readFrame(c, &ret); err != nil || ret["id"] != float64(id) {
		s.Fatalf("%s failed: %v", op, err)
	}
	return ret
}

func (s *sessionFixture) attach(ticket string, extra ...M) (net.Conn, M) {
	s.Helper()
	c, err := net.DialTimeout("unix", s.address, time.Second)
	if err != nil {
		s.Fatal(err)
	}
	s.Cleanup(func() { c.Close() })
	args := M{"protocol": protocolVersion, "path": s.dir}
	if ticket != "" {
		args["sessionID"] = s.id
		args["ticket"] = ticket
		args["path"] = "/"
	}
	for _, more := range extra {
		maps.Copy(args, more)
	}
	return c, s.call(c, 1, "attach", args)
}

func (s *sessionFixture) wait(limit time.Duration) {
	s.Helper()
	select {
	case err := <-s.finished:
		if err != nil {
			s.Fatal(err)
		}
	case <-time.After(limit):
		s.Fatal("session did not stop")
	}
}

func TestRemoteResumeScope(t *testing.T) {
	s := newSessionFixture(t, 5*time.Second)
	put(t, filepath.Join(s.dir, "doc.txt"), []byte("original"))
	c, msg := s.attach("")
	info := msg["data"].(M)
	ticket := info["ticket"].(string)
	if info["root"] != s.dir || info["generation"] != float64(1) || info["sessionID"] != s.id {
		t.Fatal("bad initial attachment")
	}
	doc := s.call(c, 2, "open", M{"path": "doc.txt"})["data"].(M)
	if s.call(c, 3, "detach", nil)["data"] != true {
		t.Fatal("detach failed")
	}
	c.Close()
	invalid, reply := s.attach("wrong")
	if reply["error"] == nil || reply["data"] != nil {
		t.Fatal("invalid resume accepted")
	}
	invalid.Close()
	c, msg = s.attach(ticket)
	info = msg["data"].(M)
	if info["generation"] != float64(2) || info["root"] != s.dir {
		t.Fatal("connection drifted to a different root")
	}
	saved := s.call(c, 2, "save", M{"path": "doc.txt", "encoding": "UTF-8", "version": doc["version"], "text": "after reconnect"})
	actual, err := os.ReadFile(filepath.Join(s.dir, "doc.txt"))
	if saved["error"] != nil || err != nil || string(actual) != "after reconnect" {
		t.Fatal("save after reconnect failed", err)
	}
	if s.call(c, 3, "endSession", nil)["data"] != true {
		t.Fatal("session still active")
	}
	s.wait(2 * time.Second)
}

func TestAttachmentPreservesSelectionKind(t *testing.T) {
	for _, kind := range []string{"file", "folder"} {
		s := newSessionFixture(t, 5*time.Second)
		path := s.dir
		if kind == "folder" {
			path = filepath.Join(s.dir, "document")
			put(t, path, []byte("file"))
		}
		c, err := net.DialTimeout("unix", s.address, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		reply := s.call(c, 1, "attach", M{"protocol": protocolVersion, "kind": kind, "path": path})
		c.Close()
		if reply["error"] == nil || reply["data"] != nil {
			t.Fatalf("opened a changed selection as %s", kind)
		}
		s.wait(2 * time.Second)
	}
}

func TestRemoteSettingsOnSessionResume(t *testing.T) {
	home := settingsHome(t)
	s := newSessionFixture(t, 5*time.Second)
	c, msg := s.attach("")
	ticket := msg["data"].(M)["ticket"].(string)
	remote := M{"kind": "remote", "version": "new", "text": "{\"editor.fontSize\":16}"}
	project := M{"kind": "workspace", "version": "new", "text": "{\"editor.tabSize\":8}"}
	if err := s.call(c, 2, "saveSettings", remote)["error"]; err != nil {
		t.Fatal(err)
	}
	if err := s.call(c, 3, "saveSettings", project)["error"]; err != nil {
		t.Fatal(err)
	}
	if s.call(c, 4, "readSettings", M{"kind": "user"})["error"] == nil {
		t.Fatal("remote accepted local scope")
	}
	c.Close()
	c, msg = s.attach(ticket)
	if msg["error"] != nil {
		t.Fatal(msg["error"])
	}
	key := workspaceKey(s.dir)
	account := s.call(c, 2, "readSettings", M{"kind": "remote"})["data"].(M)
	folder := s.call(c, 3, "readSettings", M{"kind": "workspace"})["data"].(M)
	if account["key"] != "" || account["values"].(M)["editor.fontSize"] != float64(16) ||
		folder["key"] != key || folder["values"].(M)["editor.tabSize"] != float64(8) ||
		folder["values"].(M)["_workspace"] != nil {
		t.Fatal("scope changed on resume", account, folder)
	}
	for _, p := range []string{".fairedit/settings.json", ".fairedit/workspaces/" + key + "/settings.json"} {
		st, err := os.Stat(filepath.Join(home, p))
		if err != nil || st.Mode().Perm() != 0600 {
			t.Fatal(p, st, err)
		}
	}
	if s.call(c, 4, "endSession", nil)["data"] != true {
		t.Fatal("end session failed")
	}
	s.wait(2 * time.Second)
}

func TestRemoteUploadEndsAtDisconnect(t *testing.T) {
	s := newSessionFixture(t, 5*time.Second)
	c, msg := s.attach("")
	ticket := msg["data"].(M)["ticket"].(string)
	body := bytes.Repeat([]byte{0, 0xff, 3, 5}, uploadChunk/4)
	start := M{"path": "payload.bin", "total": len(body), "token": "first"}
	write := M{"token": "first", "offset": 0, "bytes": body}
	check := func(id uint64, op string, args M) M {
		t.Helper()
		reply := s.call(c, id, op, args)
		if err := reply["error"]; err != nil {
			t.Fatalf("%s failed: %v", op, err)
		}
		result, _ := reply["data"].(M)
		return result
	}
	check(2, "uploadBegin", start)
	check(3, "uploadWrite", write)
	c.Close()
	c, msg = s.attach(ticket)
	if msg["error"] != nil {
		t.Fatal(msg["error"])
	}
	if s.call(c, 2, "uploadFinish", start)["error"] == nil {
		t.Fatal("continued an upload from a previous connection")
	}
	if list, err := os.ReadDir(s.dir); err != nil || len(list) != 1 || list[0].Name() != "test.sock" {
		t.Fatal("incomplete upload left files behind", list, err)
	}
	start["token"], write["token"] = "next", "next"
	check(3, "uploadBegin", start)
	check(4, "uploadWrite", write)
	check(5, "uploadFinish", start)
	meta := check(6, "stat", M{"path": "payload.bin"})
	block := check(7, "read", M{"path": "payload.bin", "version": meta["version"], "length": len(body)})
	if meta["size"] != "262144" || block["offset"] != "0" || block["bytes"] != base64.StdEncoding.EncodeToString(body) {
		t.Fatal("uploaded data did not round-trip through the session")
	}
	check(8, "endSession", nil)
	s.wait(2 * time.Second)
}

func TestDetachedSessionExpires(t *testing.T) {
	if retention != 30*time.Minute {
		t.Fatal("unexpected lease")
	}
	s := newSessionFixture(t, 250*time.Millisecond)
	c, _ := s.attach("")
	started := time.Now()
	c.Close()
	s.wait(2 * time.Second)
	if time.Since(started) < 240*time.Millisecond {
		t.Fatal("session expired early")
	}
}

func TestRemotePath(t *testing.T) {
	t.Setenv("HOME", "/home/test")
	for in, want := range map[string]string{
		"": "/home/test", "~": "/home/test", "~/src/project": "/home/test/src/project",
		"folder with spaces": "/home/test/folder with spaces", "/opt/project": "/opt/project",
	} {
		got, err := remotePath(in)
		if err != nil || got != want {
			t.Errorf("%q became %q: %v", in, got, err)
		}
	}
	if _, err := sessionPath("../other"); err == nil {
		t.Fatal("invalid session selector accepted")
	}
}

func TestSessionRetentionFollowsWorkspace(t *testing.T) {
	s := newSessionFixture(t, retention)
	c, msg := s.attach("")
	info := msg["data"].(M)
	ticket := info["ticket"].(string)
	if info["retention"] != float64(1800) {
		t.Fatal("incorrect initial retention")
	}
	for i, seconds := range []int{28800, 14400, 86400, 604800, 1800} {
		if s.call(c, 2, "setRetention", M{"retention": seconds})["data"] != float64(seconds) {
			t.Fatalf("could not select %d seconds", seconds)
		}
		for _, invalid := range []int{0, -1, 1, 1799, 3600, 604801} {
			if s.call(c, 3, "setRetention", M{"retention": invalid})["error"] == nil {
				t.Fatalf("accepted %d", invalid)
			}
		}
		if i%2 == 0 && s.call(c, 4, "detach", nil)["data"] != true {
			t.Fatal("explicit detach failed")
		}
		c.Close()
		c, msg = s.attach(ticket)
		if msg["data"].(M)["retention"] != float64(seconds) {
			t.Fatalf("retention did not survive reconnect for %d", seconds)
		}
	}
	s.call(c, 5, "endSession", nil)
	s.wait(2 * time.Second)
}

func TestNewSessionUsesRequestedRetention(t *testing.T) {
	// Earlier clients send nothing and expect 30 minutes.
	for asked, want := range map[int]float64{0: 1800, 14400: 14400, 604800: 604800, 3600: 1800, -1: 1800} {
		s := newSessionFixture(t, retention)
		c, msg := s.attach("", M{"retention": asked})
		info := msg["data"].(M)
		if info["retention"] != want {
			t.Errorf("asked for %d and got %v", asked, info["retention"])
		}
		c.Close()
		// Only setRetention can change a session that already exists.
		c, msg = s.attach(info["ticket"].(string), M{"retention": 86400})
		if got := msg["data"].(M)["retention"]; got != want {
			t.Errorf("resume changed %v to %v", want, got)
		}
		s.call(c, 2, "endSession", nil)
		s.wait(2 * time.Second)
	}
}

func TestLeaseChangeTakesEffectOnNextDisconnect(t *testing.T) {
	s := newSessionFixture(t, 150*time.Millisecond)
	c, msg := s.attach("")
	ticket := msg["data"].(M)["ticket"].(string)
	s.call(c, 2, "setRetention", M{"retention": 28800})
	c.Close()
	// A separate workspace must expire on its own initial lease.
	short := newSessionFixture(t, 250*time.Millisecond)
	other, _ := short.attach("")
	other.Close()
	short.wait(2 * time.Second)
	c, msg = s.attach(ticket)
	if msg["error"] != nil || msg["data"].(M)["retention"] != float64(28800) {
		t.Fatal("extended session expired with the short session")
	}
	s.call(c, 3, "endSession", nil)
	s.wait(2 * time.Second)
}
