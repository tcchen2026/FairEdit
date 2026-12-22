package main

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const readFlags = os.O_RDONLY

func readLinkIn(parent *os.File, name string) ([]byte, error) {
	dir, err := pinnedDirectory(parent)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	target, err := os.Readlink(filepath.Join(dir.Name(), name))
	if err != nil {
		return nil, err
	}
	if len(target) > maxLinkBytes {
		return nil, errUnsupported
	}
	return []byte(filepath.ToSlash(target)), nil
}

func descriptorBudget() uint64 { return 256 }

func prepareWorker(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	cmd.Dir = filepath.Dir(cmd.Path)
}

func version(s os.FileInfo) string {
	st := s.Sys().(*syscall.Win32FileAttributeData)
	return fmt.Sprintf("%d/%d/%d/%d", st.CreationTime.Nanoseconds(), st.LastWriteTime.Nanoseconds(), s.Size(), st.FileAttributes)
}

func checkReplacement(f *os.File, st os.FileInfo) ([]string, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &info); err != nil {
		return nil, err
	}
	if info.NumberOfLinks != 1 {
		return nil, errors.New("Atomic replacement would break a hard link.")
	}
	if info.FileAttributes&(windows.FILE_ATTRIBUTE_READONLY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		return nil, errors.New("Cannot replace a read-only file or reparse point.")
	}
	return nil, nil
}

func renameExclusive(source *os.File, from string, dest *os.File, to string) error {
	sourceDir, err := pinnedDirectory(source)
	if err != nil {
		return err
	}
	defer sourceDir.Close()
	destDir, err := pinnedDirectory(dest)
	if err != nil {
		return err
	}
	defer destDir.Close()
	src, err := windows.UTF16PtrFromString(filepath.Join(sourceDir.Name(), from))
	if err != nil {
		return err
	}
	dst, err := windows.UTF16PtrFromString(filepath.Join(destDir.Name(), to))
	if err != nil {
		return err
	}
	return windows.MoveFile(src, dst)
}

var replaceFileW = windows.NewLazySystemDLL("kernel32.dll").NewProc("ReplaceFileW")

// Use the final name of the opened directory, including the extended-length
// prefix. Reopen it without delete sharing to pin it for ReplaceFileW.
func pinnedDirectory(dir *os.File) (*os.File, error) {
	buf := make([]uint16, 32768)
	n, err := windows.GetFinalPathNameByHandle(windows.Handle(dir.Fd()), &buf[0], uint32(len(buf)), 0)
	if err != nil {
		return nil, err
	}
	if n == 0 || n >= uint32(len(buf)) {
		return nil, windows.ERROR_FILENAME_EXCED_RANGE
	}
	current, err := os.Open(windows.UTF16ToString(buf[:n]))
	if err != nil {
		return nil, err
	}
	before, err := dir.Stat()
	after, err2 := current.Stat()
	if err != nil || err2 != nil || !os.SameFile(before, after) {
		current.Close()
		return nil, conflict
	}
	return current, nil
}

// ReplaceFileW merges the old file's DACL and named streams into the new
// file. Never ignore metadata errors or fall back to truncating the source.
func (w *workspace) replaceFile(path string, f *os.File, s os.FileInfo, _ []string, orig, raw []byte) (os.FileInfo, error) {
	parent := filepath.Dir(path)
	dir, err := w.openDirForSave(filepath.ToSlash(parent))
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	pinned, err := pinnedDirectory(dir)
	if err != nil {
		return nil, err
	}
	defer pinned.Close()
	tmp := ".fairedit-" + rand.Text()
	relative := filepath.Join(parent, tmp)
	file, err := w.root.OpenFile(relative, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return nil, err
	}
	defer w.root.Remove(relative)
	defer file.Close()
	if _, err := file.Write(raw); err != nil {
		return nil, err
	}
	if err := file.Sync(); err != nil {
		return nil, err
	}
	written, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	dst := filepath.Join(pinned.Name(), filepath.Base(path))
	src := filepath.Join(pinned.Name(), tmp)
	current, err := readRange(f, 0, s.Size())
	if err != nil || !bytes.Equal(orig, current) || checkVersion(f, s) != nil {
		return nil, conflict
	}
	if _, err = checkReplacement(f, s); err != nil {
		return nil, err
	}
	old, err := os.Lstat(dst)
	next, err2 := os.Lstat(src)
	if err != nil || err2 != nil || !os.SameFile(s, old) || !os.SameFile(written, next) {
		return nil, conflict
	}
	dstName, err := windows.UTF16PtrFromString(dst)
	if err != nil {
		return nil, err
	}
	srcName, err := windows.UTF16PtrFromString(src)
	if err != nil {
		return nil, err
	}
	ok, _, err := replaceFileW.Call(uintptr(unsafe.Pointer(dstName)), uintptr(unsafe.Pointer(srcName)), 0, 0, 0, 0)
	if ok == 0 {
		return nil, fmt.Errorf("cannot replace file: %w", err)
	}
	now, err := w.root.Lstat(path)
	if err != nil || !os.SameFile(now, written) {
		return nil, conflict
	}
	return now, nil
}
