//go:build !windows

package main

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

const readFlags = os.O_RDONLY | unix.O_NONBLOCK | unix.O_NOFOLLOW

// Git stores the literal link bytes, including non-UTF-8 names.
func readLinkIn(parent *os.File, name string) ([]byte, error) {
	buf := make([]byte, maxLinkBytes+1)
	n, err := unix.Readlinkat(int(parent.Fd()), name, buf)
	if err != nil {
		return nil, err
	}
	if n > maxLinkBytes {
		return nil, errUnsupported
	}
	return buf[:n], nil
}

func descriptorBudget() uint64 {
	var r unix.Rlimit
	if unix.Getrlimit(unix.RLIMIT_NOFILE, &r) == nil {
		return min(256, r.Cur)
	}
	return 256
}

func prepareWorker(cmd *exec.Cmd) { cmd.Dir = "/" }

func version(s os.FileInfo) string {
	st := s.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%d/%d/%d/%d/%d", st.Dev, st.Ino, s.Size(), s.ModTime().UnixNano(), changeTime(st))
}

// Replacement changes the inode. Avoid breaking other hard links or
// implicitly dropping access controls, ownership or privileged mode bits.
func checkReplacement(f *os.File, st os.FileInfo) ([]string, error) {
	info := st.Sys().(*syscall.Stat_t)
	switch {
	case info.Nlink != 1:
		return nil, errors.New("Atomic replacement would break a hard link.")
	case int(info.Uid) != os.Geteuid() || st.Mode().Perm()&0200 == 0:
		return nil, errors.New("Only writable files owned by the current user can be replaced.")
	case st.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0:
		return nil, errors.New("This file has special permission bits.")
	}
	fd := int(f.Fd())
	n, err := unix.Flistxattr(fd, nil)
	if errors.Is(err, unix.ENOTSUP) || err == nil && n == 0 {
		return nil, nil
	}
	if err != nil || n > 64<<10 {
		return nil, errors.New("Cannot inspect extended attributes.")
	}
	data := make([]byte, n)
	n, err = unix.Flistxattr(fd, data)
	if err != nil {
		return nil, err
	}
	names := strings.Split(strings.TrimSuffix(string(data[:n]), "\x00"), "\x00")
	for _, name := range names {
		if !strings.HasPrefix(name, "user.") {
			return nil, errors.New("This file has access controls or system attributes that cannot be preserved.")
		}
	}
	return names, nil
}

func copyAttributes(src, dst *os.File, names []string) error {
	if len(names) == 0 {
		return nil
	}
	buf := make([]byte, 64<<10)
	for _, name := range names {
		n, err := unix.Fgetxattr(int(src.Fd()), name, buf)
		if err != nil {
			return err
		}
		if err = unix.Fsetxattr(int(dst.Fd()), name, buf[:n], 0); err != nil {
			return err
		}
	}
	return nil
}

func (w *workspace) replaceFile(path string, f *os.File, s os.FileInfo, attrs []string, orig, raw []byte) (os.FileInfo, error) {
	dir, err := w.openDirForSave(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	dfd := int(dir.Fd())
	name := filepath.Base(path)
	tmp := ".fairedit-" + rand.Text()
	fd, err := unix.Openat(dfd, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC, 0600)
	if err != nil {
		return nil, err
	}
	defer unix.Unlinkat(dfd, tmp, 0)
	file := os.NewFile(uintptr(fd), tmp)
	defer file.Close()
	st := s.Sys().(*syscall.Stat_t)
	if err = file.Chown(-1, int(st.Gid)); err != nil {
		return nil, err
	}
	if _, err = file.Write(raw); err != nil {
		return nil, err
	}
	if err = file.Chmod(s.Mode().Perm()); err != nil {
		return nil, err
	}
	if err = copyAttributes(f, file, attrs); err != nil {
		return nil, err
	}
	if err = file.Sync(); err != nil {
		return nil, err
	}
	var dst unix.Stat_t
	current, err := readRange(f, 0, s.Size())
	if err != nil || !bytes.Equal(orig, current) {
		return nil, conflict
	}
	if unix.Fstatat(dfd, name, &dst, unix.AT_SYMLINK_NOFOLLOW) != nil || dst.Ino != st.Ino || dst.Dev != st.Dev || checkVersion(f, s) != nil {
		return nil, conflict
	}
	if err = unix.Renameat(dfd, tmp, dfd, name); err != nil {
		return nil, err
	}
	if err = dir.Sync(); err != nil {
		return nil, fmt.Errorf("replacement complete, directory sync failed: %w", err)
	}
	return file.Stat()
}
