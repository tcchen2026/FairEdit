//go:build !windows

package main

import (
	"os"
	"os/exec"
	"syscall"
	"time"

	"github.com/creack/pty"
)

type shellProcess struct {
	path          string
	input, output *os.File
	cmd           *exec.Cmd
}

func termSize(a Args) *pty.Winsize {
	cols, rows := terminalDimensions(a)
	return &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)}
}

func startShell(base string, a Args) (*shellProcess, error) {
	shell := os.Getenv("SHELL")
	if shell == "" || shell[0] != '/' {
		shell = "/bin/sh"
	}
	cmd := exec.Command(shell, "-i")
	cmd.Dir = base
	cmd.Env = append(cmd.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor", "TERM_PROGRAM=FairEdit")
	f, err := pty.StartWithSize(cmd, termSize(a))
	if err != nil {
		return nil, err
	}
	return &shellProcess{path: cmd.Path, input: f, output: f, cmd: cmd}, nil
}

func (p *shellProcess) stop() {
	_ = p.cmd.Process.Signal(syscall.SIGHUP)
	_ = p.output.Close()
	time.AfterFunc(time.Second, func() { _ = p.cmd.Process.Kill() })
}

func (p *shellProcess) wait() { _ = p.cmd.Wait() }

func (p *shellProcess) resize(a Args) error {
	return pty.Setsize(p.output, termSize(a))
}
