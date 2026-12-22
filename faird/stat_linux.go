package main

import (
	"golang.org/x/sys/unix"
	"os"
	"syscall"
)

func renameExclusive(source *os.File, from string, dest *os.File, to string) error {
	return unix.Renameat2(int(source.Fd()), from, int(dest.Fd()), to, unix.RENAME_NOREPLACE)
}

func changeTime(st *syscall.Stat_t) int64 {
	return st.Ctim.Nano()
}
