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
	return sessionAt(t, dir, "test.sock", lease)
}

func sessionAt(t *testing.T, dir, name string, lease time.Duration) *sessionFixture {
	t.Helper()
	address := filepath.Join(dir, name)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: address, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	s := &sessionFixture{t, address, dir, strings.Repeat("a", 32), make(chan error, 1)}
	if len(name) == 32 {
		s.id = name
	}
	t.Cleanup(func() { listener.Close() })
	go func() { s.finished <- runSession(listener, s.id, lease) }()
	return s
}

func TestAccountSessionsSwitchAndRecovery(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	first := sessionAt(t, dir, strings.Repeat("b", 32), retention)
	second := sessionAt(t, dir, strings.Repeat("c", 32), retention)
	a, hello := first.attach("", M{"account": true, "retention": 604800})
	original := hello["data"].(M)
	b, _ := second.attach("", M{"account": true})
	if second.call(b, 2, "detach", nil)["data"] != true {
		t.Fatal("detach")
	}
	b.Close()
	// Listing through an attached workspace must also include the caller.
	var rows []any
	for until := time.Now().Add(time.Second); time.Now().Before(until); {
		reply := first.call(a, 2, "sessions", nil)["data"].(M)
		rows = reply["sessions"].([]any)
		if len(rows) == 2 && rows[0].(M)["remaining"].(float64) > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(rows) != 2 || rows[0].(M)["id"] != second.id || rows[0].(M)["remaining"] == float64(0) || rows[1].(M)["id"] != first.id {
		t.Fatal("detached session should come first", rows)
	}
	for _, row := range rows {
		if len(row.(M)) != 6 || row.(M)["ticket"] != nil {
			t.Fatal("unexpected session fields")
		}
	}
	move := M{"sessionID": first.id, "kind": "switch", "generation": 1}
	next, joined := first.attach("", move)
	if joined["error"] != nil {
		t.Fatal(joined["error"])
	}
	updated := joined["data"].(M)
	if updated["generation"] != float64(2) || updated["retention"] != float64(604800) ||
		updated["ticket"] == original["ticket"] || updated["root"] != first.dir {
		t.Fatal("incorrect handover")
	}
	var notice M
	if err := readFrame(a, &notice); err != nil || notice["event"] != "sessionMoved" || notice["data"] != true {
		t.Fatal("missing handover notice", err)
	}
	a.Close()
	// A client that was asleep may miss the notice. Its normal retry is
	// rejected without interrupting the new controller.
	stale, reply := first.attach(original["ticket"].(string))
	if reply["error"] != "Session moved to another device." {
		t.Fatal("old automatic reconnect succeeded")
	}
	stale.Close()
	oldSelection, reply := first.attach("", move)
	if reply["error"] == nil {
		t.Fatal("stale list selection succeeded")
	}
	oldSelection.Close()
	if first.call(next, 3, "ping", nil)["data"] != true {
		t.Fatal("new device was interrupted")
	}
	if first.call(next, 4, "detach", nil)["data"] != true {
		t.Fatal("detach after move")
	}
	next.Close()
	back, reply := first.attach("", M{"kind": "switch", "sessionID": first.id})
	if reply["error"] != nil || reply["data"].(M)["generation"] != float64(3) {
		t.Fatal("manual reconnect failed")
	}
	first.call(back, 5, "endSession", nil)
	first.wait(time.Second)
	last, reply := second.attach("", M{"kind": "switch", "sessionID": second.id, "generation": 1})
	if reply["error"] != nil {
		t.Fatal("could not open detached session")
	}
	second.call(last, 2, "endSession", nil)
	second.wait(time.Second)
	summary, err := listSessions(dir)
	if err != nil || len(summary["sessions"].([]sessionSummary)) != 0 {
		t.Fatal("closed session was listed", err)
	}
}

func TestPrivateSessionAndExpiry(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	s := sessionAt(t, dir, strings.Repeat("d", 32), 250*time.Millisecond)
	c, _ := s.attach("")
	list, err := listSessions(dir)
	if err != nil || len(list["sessions"].([]sessionSummary)) != 0 {
		t.Fatal("private session in account list", err)
	}
	denied, reply := s.attach("", M{"kind": "switch", "sessionID": s.id})
	if reply["error"] == nil {
		t.Fatal("private session was shared")
	}
	denied.Close()
	s.call(c, 2, "detach", nil)
	c.Close()
	for range 6 {
		time.Sleep(50 * time.Millisecond)
		listSessions(dir)
	}
	s.wait(150 * time.Millisecond)
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := listSessions(dir); err == nil {
		t.Fatal("accepted a public session directory")
	}
}

func TestDetachedCountdownDoesNotRenewSession(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	s := sessionAt(t, dir, strings.Repeat("e", 32), 1500*time.Millisecond)
	c, _ := s.attach("", M{"account": true})
	s.call(c, 2, "detach", nil)
	c.Close()
	seen := make(map[int]bool)
	until := time.Now().Add(3 * time.Second)
	for time.Now().Before(until) {
		page, err := listSessions(dir)
		if err != nil {
			t.Fatal(err)
		}
		rows := page["sessions"].([]sessionSummary)
		if len(rows) == 0 {
			break
		}
		seen[rows[0].Remaining] = true
		time.Sleep(50 * time.Millisecond)
	}
	if !seen[2] || !seen[1] {
		t.Fatal("missing countdown", seen)
	}
	s.wait(time.Second)
}

func TestSwitchWhenOldDeviceStopsReading(t *testing.T) {
	s := newSessionFixture(t, retention)
	old, _ := s.attach("", M{"account": true})
	// Stop draining the socket and fill the old attachment's reply queue.
	// Its reader must still exit when a write to the old device times out.
	var packet bytes.Buffer
	if err := writeFrame(&packet, request{ID: 2, Op: "cancelSearch"}); err != nil {
		t.Fatal(err)
	}
	old.SetWriteDeadline(time.Now().Add(250 * time.Millisecond))
	if n, err := old.Write(bytes.Repeat(packet.Bytes(), 4096)); n == 0 || (err != nil && !os.IsTimeout(err)) {
		t.Fatal("could not queue old replies", n, err)
	}
	next, reply := s.attach("", M{"kind": "switch", "sessionID": s.id, "generation": 1})
	if reply["error"] != nil || s.call(next, 2, "ping", nil)["data"] != true {
		t.Fatal("old device blocked the new controller", reply["error"])
	}
	s.call(next, 3, "endSession", nil)
	s.wait(time.Second)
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
	if retention != 8*time.Hour {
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
	if info["retention"] != float64(28800) {
		t.Fatal("incorrect initial retention")
	}
	for i, seconds := range []int{1800, 604800, 28800} {
		if s.call(c, 2, "setRetention", M{"retention": seconds})["data"] != float64(seconds) {
			t.Fatalf("could not select %d seconds", seconds)
		}
		for _, invalid := range []int{0, -1, 1, 1799, 3600, 14400, 86400, 604801} {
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
	for _, invalid := range []int{-1, 3600, 14400, 86400} {
		s := newSessionFixture(t, retention)
		_, msg := s.attach("", M{"retention": invalid})
		if msg["error"] == nil {
			t.Fatalf("accepted %d seconds for a new session", invalid)
		}
		s.wait(time.Second)
	}
	for asked, want := range map[int]float64{0: 28800, 1800: 1800, 28800: 28800, 604800: 604800} {
		s := newSessionFixture(t, retention)
		c, msg := s.attach("", M{"retention": asked})
		info := msg["data"].(M)
		if info["retention"] != want {
			t.Errorf("asked for %d and got %v", asked, info["retention"])
		}
		c.Close()
		// Only setRetention can change a session that already exists.
		c, msg = s.attach(info["ticket"].(string), M{"retention": 1800})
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
