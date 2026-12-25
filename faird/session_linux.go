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

// Earlier clients refuse a new session with any other duration. A client that
// prefers a different one asks for it when it attaches.
const retention = 30 * time.Minute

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
	return fmt.Sprintf("/tmp/fairedit-%d-%s/attach", os.Geteuid(), id), nil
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
	if err := os.Mkdir(dir, 0700); err != nil {
		return "", err
	}
	started := false
	defer func() {
		if !started {
			os.Remove(path)
			os.Remove(dir)
		}
	}()
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return "", err
	}
	listener.SetUnlinkOnClose(false)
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
	started = true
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
	st, err := os.Lstat(filepath.Dir(path))
	if err != nil || !st.IsDir() || st.Mode().Perm() != 0700 || int(st.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() {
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
	defer os.Remove(filepath.Dir(path))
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

// One process owns a pinned directory and the PTYs of a single workspace.
// Failed resume attempts never reset the monotonic lease.
func runSession(listener *net.UnixListener, id string, lease time.Duration) error {
	var owner *workspace
	defer func() {
		if owner != nil {
			owner.saves.Lock()
			owner.close()
			owner.saves.Unlock()
		}
	}()
	ticket := rand.Text() + rand.Text()
	expiry := time.Now().Add(15 * time.Second)
	generation := 0
	for {
		if !time.Now().Before(expiry) {
			return nil
		}
		if err := listener.SetDeadline(expiry); err != nil {
			return err
		}
		conn, err := listener.AcceptUnix()
		if err != nil {
			if errors.Is(err, os.ErrDeadlineExceeded) {
				return nil
			}
			return err
		}
		if !trustedPeer(conn) {
			conn.Close()
			continue
		}
		deadline := time.Now().Add(5 * time.Second)
		if expiry.Before(deadline) {
			deadline = expiry
		}
		conn.SetDeadline(deadline)
		var q request
		if readFrameLimit(conn, &q, 16<<10) != nil || q.Op != "attach" || q.Args.Protocol != protocolVersion || !time.Now().Before(expiry) {
			conn.Close()
			continue
		}
		fail := func(reason string) {
			_ = writeFrame(conn, M{"id": q.ID, "error": reason})
			conn.Close()
		}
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
			if validRetention(q.Args.Retention) {
				lease = time.Duration(q.Args.Retention) * time.Second
			}
		} else if q.Args.SessionID != id || subtle.ConstantTimeCompare([]byte(q.Args.Ticket), []byte(ticket)) != 1 {
			fail("Remote session unavailable or expired.")
			continue
		}
		root, e := owner.root.OpenRoot(".")
		if e != nil {
			fail("Cannot reopen the remote workspace.")
			return e
		}
		w := newWorkspace(root, owner.base, owner.only)
		w.remote = true
		w.lease = lease
		w.terms = owner.terms
		w.saves = owner.saves
		generation++
		info := M{"protocol": protocolVersion, "serverVersion": buildVersion, "root": owner.base, "name": filepath.Base(owner.base), "only": owner.only,
			"sessionID": id, "ticket": ticket, "generation": generation, "retention": int(lease / time.Second)}
		if writeFrame(conn, M{"id": q.ID, "data": info}) != nil {
			w.detach()
			conn.Close()
			if generation == 1 {
				return nil
			}
			continue
		}
		_ = conn.SetDeadline(time.Time{})
		end := w.serve(conn, conn, conn)
		lease = w.lease
		expiry = time.Now().Add(lease)
		conn.Close()
		w.detach()
		if end {
			return nil
		}
	}
}
