package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const protocolVersion = 1

const retention = 8 * time.Hour

func remoteCommand(args []string) (bool, error) {
	switch {
	case len(args) == 1 && args[0] == "--bridge":
		return true, bridge(os.Stdin, os.Stdout)
	case len(args) == 2 && args[0] == "--daemon":
		return true, daemon(args[1])
	}
	return false, nil
}

func sessionPath(id string) (string, error) {
	if len(id) != 32 {
		return "", errors.New("invalid session ID")
	}
	if _, err := hex.DecodeString(id); err != nil {
		return "", errors.New("invalid session ID")
	}
	// The public socket name and the private resume ticket are independent.
	return filepath.Join(sessionDirectory(), id), nil
}

func sessionDirectory() string {
	return fmt.Sprintf("/tmp/fairedit-sessions-%d", os.Geteuid())
}

func checkSessionDirectory(path string) error {
	st, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !st.IsDir() || st.Mode().Perm() != 0700 || int(st.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() {
		return errors.New("Invalid FairEdit session directory.")
	}
	return nil
}

func trustedPeer(conn *net.UnixConn) bool {
	raw, err := conn.SyscallConn()
	if err != nil {
		return false
	}
	trusted := false
	err = raw.Control(func(fd uintptr) {
		cred, e := unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
		trusted = e == nil && cred.Uid == uint32(os.Geteuid())
	})
	return err == nil && trusted
}

func startDaemon() (string, error) {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", err
	}
	id := hex.EncodeToString(random[:])
	path, _ := sessionPath(id)
	dir := filepath.Dir(path)
	if err := os.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", err
	}
	if err := checkSessionDirectory(dir); err != nil {
		return "", err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return "", err
	}
	defer listener.Close()
	fd, err := listener.File()
	if err != nil {
		return "", err
	}
	defer fd.Close()
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	child := exec.Command(exe, "--daemon", id)
	child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	child.ExtraFiles = []*os.File{fd}
	child.Dir = "/"
	for _, v := range os.Environ() {
		if !strings.HasPrefix(v, "SSH_") && !strings.HasPrefix(v, "DISPLAY=") && !strings.HasPrefix(v, "WAYLAND_DISPLAY=") {
			child.Env = append(child.Env, v)
		}
	}
	// All three standard streams use /dev/null. Closing SSH cannot send a
	// hangup to the daemon or leave a pipe keeping the transport alive.
	if err = child.Start(); err != nil {
		return "", err
	}
	listener.SetUnlinkOnClose(false)
	_ = child.Process.Release()
	return path, nil
}

// The picker owns only an open directory. The first attach consumes the
// transport and permanently switches it to a single workspace.
func bridge(in io.Reader, out io.Writer) error {
	q, err := selectRemote(in, out)
	if err != nil {
		return err
	}
	fail := func(reason string) error { return writeFrame(out, M{"id": q.ID, "error": reason}) }
	if q.Op != "attach" || q.Args.Protocol != protocolVersion {
		return fail("Incompatible FairEdit service.")
	}
	var path string
	if q.Args.SessionID == "" {
		if q.Args.Ticket != "" {
			return fail("Missing session ID.")
		}
		path, err = startDaemon()
		if err != nil {
			return fail("Cannot start the remote workspace: " + err.Error())
		}
	} else {
		path, err = sessionPath(q.Args.SessionID)
		if err != nil {
			return fail("Invalid session ID.")
		}
	}
	if checkSessionDirectory(filepath.Dir(path)) != nil {
		return fail("Remote session unavailable or expired.")
	}
	conn, err := net.DialTimeout("unix", path, 4*time.Second)
	if err != nil {
		return fail("Remote session unavailable or expired.")
	}
	defer conn.Close()
	if !trustedPeer(conn.(*net.UnixConn)) {
		return fail("Remote session has a different owner.")
	}
	if err = writeFrame(conn, q); err != nil {
		return err
	}
	go func() {
		_, _ = io.Copy(conn, in)
		_ = conn.(*net.UnixConn).CloseWrite()
	}()
	_, err = io.Copy(out, conn)
	return err
}

func daemon(id string) error {
	path, err := sessionPath(id)
	if err != nil {
		return err
	}
	fd := os.NewFile(3, "listener")
	l, err := net.FileListener(fd)
	fd.Close()
	if err != nil {
		return err
	}
	defer l.Close()
	listener, ok := l.(*net.UnixListener)
	if !ok || listener.Addr().String() != path {
		return errors.New("unexpected session socket")
	}
	defer os.Remove(path)
	return runSession(listener, id, retention)
}

func remotePath(value string) (string, error) {
	if len(value) > 4096 || strings.IndexByte(value, 0) >= 0 {
		return "", errors.New("invalid remote path")
	}
	if filepath.IsAbs(value) {
		return value, nil
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return "", errors.New("remote home is unavailable")
	}
	if value == "~" || value == "" || value == "." {
		return home, nil
	}
	return filepath.Join(home, strings.TrimPrefix(value, "~/")), nil
}

type handshake struct {
	conn *net.UnixConn
	req  request
}

// Accept the short control handshake independently of the long-lived client.
// A sleeping client must not block the next device or a status request.
func acceptSessions(listener *net.UnixListener, stop <-chan struct{}, incoming chan<- handshake) {
	defer close(incoming)
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			return
		}
		conn.SetDeadline(time.Now().Add(4 * time.Second))
		var q request
		if !trustedPeer(conn) || readFrameLimit(conn, &q, 16<<10) != nil || q.Args.Protocol != protocolVersion {
			conn.Close()
			continue
		}
		select {
		case incoming <- handshake{conn, q}:
		case <-stop:
			conn.Close()
			return
		}
	}
}

// Only this loop changes the controller, lease and ticket. A status check
// or an unsuccessful attachment cannot reset the monotonic deadline.
func runSession(listener *net.UnixListener, id string, lease time.Duration) error {
	stop := make(chan struct{})
	requests := make(chan handshake)
	go acceptSessions(listener, stop, requests)
	defer close(stop)
	defer listener.Close()
	dir := filepath.Dir(listener.Addr().String())
	var owner, active *workspace
	var client *net.UnixConn
	var finished chan bool
	var account bool
	expiry := time.Now().Add(15 * time.Second)
	finish := func() {
		lease = active.lease
		expiry = time.Now().Add(lease)
		client.Close()
		active.detach()
		active, client, finished = nil, nil, nil
	}
	defer func() {
		if active != nil {
			client.Close()
			<-finished
			finish()
		}
		if owner != nil {
			owner.saves.Lock()
			owner.close()
			owner.saves.Unlock()
		}
	}()
	ticket := rand.Text() + rand.Text()
	var generation uint64
	for {
		var timeout <-chan time.Time
		if active == nil {
			timeout = time.After(time.Until(expiry))
		}
		var h handshake
		select {
		case <-timeout:
			return nil
		case end := <-finished:
			finish()
			if end {
				return nil
			}
			continue
		case next, ok := <-requests:
			if !ok {
				return nil
			}
			h = next
		}
		conn, q := h.conn, h.req
		if active == nil && !time.Now().Before(expiry) {
			conn.Close()
			return nil
		}
		if q.Op == "status" {
			var info sessionSummary
			if account && owner != nil {
				info = sessionSummary{ID: id, Root: owner.base, Only: owner.only, Generation: generation, Terminals: len(owner.terms.views())}
				if active == nil {
					info.Remaining = max(1, int((time.Until(expiry)+time.Second-1)/time.Second))
				}
			}
			_ = writeFrame(conn, info)
			conn.Close()
			continue
		}
		fail := func(reason string) {
			_ = writeFrame(conn, M{"id": q.ID, "error": reason})
			conn.Close()
		}
		if q.Op != "attach" {
			fail("Invalid session request.")
			continue
		}
		moving := q.Args.Kind == "switch"
		if owner == nil {
			if q.Args.SessionID != "" || q.Args.Ticket != "" {
				fail("Remote session unavailable.")
				continue
			}
			path, e := remotePath(q.Args.Path)
			if e == nil {
				owner, e = openWorkspace(path)
			}
			if e != nil {
				fail(e.Error())
				return nil
			}
			kind := q.Args.Kind
			if kind != "" {
				selected := owner.base
				if owner.only != "" {
					selected = filepath.Join(selected, owner.only)
				}
				if selected != filepath.Clean(path) {
					fail("The selected path changed. Select the actual file or folder again.")
					return nil
				}
			}
			if kind != "" && (kind != "folder" && kind != "file" || (kind == "file") != (owner.only != "")) {
				fail("The selected path changed type. Select it again.")
				return nil
			}
			if q.Args.Retention != 0 {
				if !validRetention(q.Args.Retention) {
					fail("Unsupported session retention.")
					return nil
				}
				lease = time.Duration(q.Args.Retention) * time.Second
			}
			account = q.Args.Account
		} else if q.Args.SessionID != id {
			fail("Remote session unavailable or expired.")
			continue
		} else if moving {
			// An explicit switch belongs to the authenticated Linux account.
			// The ticket authorizes automatic recovery only for its controller.
			if !account || q.Args.Ticket != "" || (q.Args.Generation != 0 && q.Args.Generation != generation) {
				fail("Session changed. Refresh Active Sessions and try again.")
				continue
			}
		} else if subtle.ConstantTimeCompare([]byte(q.Args.Ticket), []byte(ticket)) != 1 {
			fail("Session moved to another device.")
			continue
		}
		root, e := owner.root.OpenRoot(".")
		if e != nil {
			fail("Cannot reopen the remote workspace.")
			return e
		}
		if active != nil {
			if moving {
				active.moved.Store(true)
				client.SetWriteDeadline(time.Now().Add(300 * time.Millisecond))
				client.CloseRead()
			}
			select {
			case end := <-finished:
				finish()
				if end {
					root.Close()
					fail("Remote session unavailable or expired.")
					return nil
				}
			case <-time.After(time.Second):
				root.Close()
				fail("Session is busy. Try again shortly.")
				continue
			}
		}
		if moving {
			ticket = rand.Text() + rand.Text()
		}
		w := newWorkspace(root, owner.base, owner.only)
		w.remote = true
		w.sessionList = func() (M, error) { return listSessions(dir) }
		w.lease = lease
		w.terms = owner.terms
		w.saves = owner.saves
		generation++
		info := M{"protocol": protocolVersion, "serverVersion": buildVersion, "root": owner.base, "name": filepath.Base(owner.base), "only": owner.only,
			"sessionID": id, "ticket": ticket, "generation": generation, "retention": int(lease / time.Second),
			"terminals": owner.terms.views()}
		if writeFrame(conn, M{"id": q.ID, "data": info}) != nil {
			w.detach()
			conn.Close()
			if generation == 1 {
				return nil
			}
			continue
		}
		_ = conn.SetDeadline(time.Time{})
		active, client = w, conn
		finished = make(chan bool, 1)
		go func(done chan<- bool) { done <- w.serve(conn, conn, conn) }(finished)
	}
}
