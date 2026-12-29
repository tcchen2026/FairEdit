package main

import (
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode"
)

const maxSessions = 64

// Ask the account's live daemons directly. There is no on-disk index to
// invalidate, and checking a session never attaches or extends its lifetime.
type sessionSummary struct {
	ID         string `json:"id"`
	Root       string `json:"root"`
	Only       string `json:"only"`
	Generation uint64 `json:"generation"`
	Terminals  int    `json:"terminals"`
	Remaining  int    `json:"remaining"` // 0 while connected
}

func sessionStatus(path string, timeout time.Duration) (sessionSummary, error) {
	var info sessionSummary
	conn, err := net.DialTimeout("unix", path, timeout)
	if err != nil {
		return info, err
	}
	defer conn.Close()
	if !trustedPeer(conn.(*net.UnixConn)) {
		return info, errors.New("Different session owner.")
	}
	conn.SetDeadline(time.Now().Add(timeout))
	if err = writeFrame(conn, request{Op: "status", Args: Args{Protocol: protocolVersion}}); err != nil {
		return info, err
	}
	err = readFrameLimit(conn, &info, 32<<10)
	return info, err
}

func listSessions(dir string) (M, error) {
	items := []sessionSummary{}
	if err := checkSessionDirectory(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return M{"sessions": items, "partial": false}, nil
		}
		return nil, err
	}
	f, err := os.OpenFile(dir, readFlags, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	entries, err := f.ReadDir(4*maxSessions + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	partial := len(entries) > 4*maxSessions
	deadline := time.Now().Add(time.Second)
	for _, entry := range entries[:min(len(entries), 4*maxSessions)] {
		if len(items) == maxSessions || time.Now().After(deadline) {
			partial = true
			break
		}
		if _, err := sessionPath(entry.Name()); err != nil || entry.Type()&os.ModeSocket == 0 {
			continue
		}
		info, err := sessionStatus(filepath.Join(dir, entry.Name()), 100*time.Millisecond)
		if err != nil {
			// A process killed by the OS can leave a socket without a listener.
			if !errors.Is(err, syscall.ECONNREFUSED) && !errors.Is(err, os.ErrNotExist) {
				partial = true
			}
			continue
		}
		if info.ID == "" {
			continue // private or still starting
		}
		if info.ID != entry.Name() || !filepath.IsAbs(info.Root) || len(info.Root) > 4096 ||
			len(info.Only) > 255 || strings.IndexFunc(info.Root+info.Only, unicode.IsControl) >= 0 {
			partial = true
			continue
		}
		items = append(items, info)
	}
	slices.SortFunc(items, func(a, b sessionSummary) int {
		if a.Remaining != b.Remaining {
			if a.Remaining == 0 {
				return 1
			}
			if b.Remaining == 0 {
				return -1
			}
			return a.Remaining - b.Remaining
		}
		return strings.Compare(a.Root, b.Root)
	})
	return M{"sessions": items, "partial": partial}, nil
}
