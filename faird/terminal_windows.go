package main

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

type shellProcess struct {
	path          string
	input, output *os.File
	mu            sync.Mutex
	console       windows.Handle
	done          chan struct{}
}

func termSize(a Args) windows.Coord {
	cols, rows := terminalDimensions(a)
	return windows.Coord{X: int16(cols), Y: int16(rows)}
}

// The pseudoconsole attribute passes an opaque HPCON value, unlike other
// startup attributes that take pointers to buffers.
var kernel = windows.NewLazySystemDLL("kernel32.dll")
var updateAttribute = kernel.NewProc("UpdateProcThreadAttribute")

func launchShell(base, shell string, console windows.Handle) (windows.Handle, error) {
	attributes, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return 0, err
	}
	defer attributes.Delete()
	var si windows.StartupInfoEx
	si.Cb = uint32(unsafe.Sizeof(si))
	// On Windows 10, CreateProcess can copy the parent's redirected stdio
	// even with handle inheritance off. Explicit null handles let ConPTY
	// supply all three streams without exposing the workspace protocol.
	si.Flags = windows.STARTF_USESTDHANDLES
	si.ProcThreadAttributeList = attributes.List()
	ok, _, err := updateAttribute.Call(uintptr(unsafe.Pointer(si.ProcThreadAttributeList)),
		0, windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, uintptr(console), unsafe.Sizeof(console), 0, 0)
	if ok == 0 {
		return 0, err
	}
	application, err := windows.UTF16PtrFromString(shell)
	if err != nil {
		return 0, err
	}
	line, err := windows.UTF16PtrFromString(windows.ComposeCommandLine([]string{shell, "/d"}))
	if err != nil {
		return 0, err
	}
	cwd, err := windows.UTF16PtrFromString(base)
	if err != nil {
		return 0, err
	}
	var pi windows.ProcessInformation
	err = windows.CreateProcess(application, line, nil, nil, false,
		windows.EXTENDED_STARTUPINFO_PRESENT, nil, cwd, &si.StartupInfo, &pi)
	if err != nil {
		return 0, err
	}
	windows.CloseHandle(pi.Thread)
	return pi.Process, nil
}

func startShell(base string, a Args) (*shellProcess, error) {
	if kernel.NewProc("CreatePseudoConsole").Find() != nil {
		return nil, errors.New("The terminal requires Windows 10 version 1809 or later.")
	}
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return nil, err
	}
	shell := filepath.Join(system, "cmd.exe")
	childIn, input, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer childIn.Close()
	output, childOut, err := os.Pipe()
	if err != nil {
		input.Close()
		return nil, err
	}
	defer childOut.Close()
	var console windows.Handle
	err = windows.CreatePseudoConsole(termSize(a), windows.Handle(childIn.Fd()),
		windows.Handle(childOut.Fd()), 0, &console)
	if err != nil {
		input.Close()
		output.Close()
		return nil, err
	}
	handle, err := launchShell(base, shell, console)
	if err != nil {
		input.Close()
		output.Close()
		windows.ClosePseudoConsole(console)
		return nil, err
	}
	p := &shellProcess{path: shell, input: input, output: output, console: console, done: make(chan struct{})}
	go func() {
		windows.WaitForSingleObject(handle, windows.INFINITE)
		windows.CloseHandle(handle)
		p.stop()
		close(p.done)
	}()
	return p, nil
}

// Closing a pseudoconsole can block while it emits its last screen. Keep
// draining output independently, even if the UI has closed this tab.
func (p *shellProcess) stop() {
	p.mu.Lock()
	handle := p.console
	p.console = 0
	p.mu.Unlock()
	if handle != 0 {
		go func() {
			windows.ClosePseudoConsole(handle)
			p.input.Close()
		}()
	}
}

func (p *shellProcess) wait() {
	p.output.Close()
	<-p.done
}

func (p *shellProcess) resize(a Args) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.console == 0 {
		return os.ErrClosed
	}
	return windows.ResizePseudoConsole(p.console, termSize(a))
}
