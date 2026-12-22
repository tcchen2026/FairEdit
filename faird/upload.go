package main

import (
	"crypto/rand"
	"errors"
	"io"
	"os"
	"path"
	"sync"
	"time"
)

const uploadChunk = 256 << 10

// One temporary file belongs to one transport. Neither a reconnect nor a
// late packet may continue an upload from a previous transport.
type uploadSlot struct {
	mu      sync.Mutex
	pending *upload
}

type upload struct {
	parent                *os.Root
	file                  *os.File
	token, dir, name, tmp string
	total, written        int64
	timeout               *time.Timer
}

func (s *uploadSlot) discard() {
	if u := s.pending; u != nil {
		u.timeout.Stop()
		u.file.Close()
		if u.tmp != "" {
			u.parent.Remove(u.tmp)
		}
		u.parent.Close()
		s.pending = nil
	}
}

func (s *uploadSlot) close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.discard()
}

func (w *workspace) beginUpload(a Args) error {
	if err := w.checkEntry(a.Path); err != nil {
		return err
	}
	if a.Total < 0 || a.Total > 1<<53-1 {
		return errors.New("Invalid upload size.")
	}
	if _, err := w.root.Lstat(a.Path); err == nil {
		return os.ErrExist
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	dir := path.Dir(a.Path)
	parent, err := w.directoryRoot(dir)
	if err != nil {
		return err
	}
	tmp := ".fairedit-upload-" + rand.Text()
	f, err := parent.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		parent.Close()
		return err
	}
	u := &upload{file: f, parent: parent, dir: dir, tmp: tmp, name: path.Base(a.Path), total: a.Total, token: a.Token}
	w.uploads.pending = u
	u.timeout = time.AfterFunc(2*time.Minute, func() {
		w.uploads.mu.Lock()
		defer w.uploads.mu.Unlock()
		if w.uploads.pending == u {
			w.uploads.discard()
		}
	})
	return nil
}

func (w *workspace) receiveUpload(op string, a Args) error {
	s := &w.uploads
	s.mu.Lock()
	defer s.mu.Unlock()
	if !w.remote || w.only != "" || w.disconnected() || a.Token == "" || len(a.Token) > 64 {
		return errors.New("Upload requires an active SSH folder.")
	}
	if op == "uploadBegin" {
		if s.pending != nil {
			return errors.New("Another upload is in progress.")
		}
		return w.beginUpload(a)
	}
	u := s.pending
	if u == nil || u.token != a.Token {
		return errors.New("Upload expired.")
	}
	switch op {
	case "uploadCancel":
		s.discard()
		return nil
	case "uploadWrite":
		if a.Offset != u.written || len(a.Bytes) == 0 || len(a.Bytes) > uploadChunk || int64(len(a.Bytes)) > u.total-u.written {
			s.discard()
			return errors.New("Invalid upload offset or length.")
		}
		if _, err := u.file.Write(a.Bytes); err != nil {
			s.discard()
			return err
		}
		u.written += int64(len(a.Bytes))
		u.timeout.Reset(2 * time.Minute)
		return nil
	case "uploadFinish":
		defer s.discard()
		if u.written != u.total {
			return io.ErrUnexpectedEOF
		}
		if err := u.file.Sync(); err != nil {
			return err
		}
		written, err := u.file.Stat()
		if err != nil {
			return err
		}
		if err = u.file.Close(); err != nil {
			return err
		}
		w.saves.Lock()
		defer w.saves.Unlock()
		parent, err := u.parent.Open(".")
		if err != nil {
			return err
		}
		defer parent.Close()
		pinned, e1 := parent.Stat()
		live, e2 := w.lstat(u.dir)
		st, e3 := u.parent.Lstat(u.tmp)
		if e1 != nil || e2 != nil || e3 != nil || w.disconnected() || !os.SameFile(pinned, live) || !os.SameFile(written, st) || st.Size() != u.total {
			return errChanged
		}
		if err = renameExclusive(parent, u.tmp, parent, u.name); err != nil {
			return err
		}
		u.tmp = ""
		w.skips.clear()
		return nil
	}
	return errors.New("Unknown upload operation.")
}
