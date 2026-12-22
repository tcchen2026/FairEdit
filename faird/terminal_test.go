package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"testing"
	"time"
)

func TestCloseTerminalWithNoDisplayCredit(t *testing.T) {
	w, err := openWorkspace(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer w.close()
	info, err := w.terms.start(w, Args{Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	id := info["id"].(int)
	w.terms.mu.Lock()
	tab := w.terms.tabs[id]
	w.terms.mu.Unlock()
	tab.mu.Lock()
	link := tab.link
	tab.history.append(bytes.Repeat([]byte("x"), 12*terminalChunk))
	link.wake()
	tab.mu.Unlock()
	timeout := time.After(5 * time.Second)
	for range cap(link.credit) {
		select {
		case <-w.output:
		case <-timeout:
			t.Fatal("terminal did not fill its display window")
		}
	}
	if err := w.terms.command(w, "termClose", Args{Terminal: id}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-link.stop:
	default:
		t.Fatal("output pump is still waiting for a closed view")
	}
	if _, err := w.terms.resume(w, Args{Terminal: id}); err == nil {
		t.Fatal("closed terminal retained a slot")
	}
	select {
	case event := <-w.output:
		if event["event"] != "termExit" || event["data"].(M)["id"] != id {
			t.Fatalf("unexpected final event %v", event["event"])
		}
	case <-timeout:
		t.Fatal("closing a stalled terminal lost its exit notification")
	}
}

// A real parent with piped standard handles reproduces the Windows 10 case
// where cmd.exe can inherit the protocol pipes despite using a pseudoconsole.
func TestIndependentTerminalStreams(t *testing.T) {
	if os.Getenv("FAIREDIT_TERMINAL_TEST_SERVER") == "1" {
		w, err := openWorkspace(".")
		if err != nil {
			t.Fatal(err)
		}
		w.serve(os.Stdin, os.Stdout, nil)
		w.close()
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestIndependentTerminalStreams$")
	cmd.Dir = t.TempDir()
	cmd.Env = append(cmd.Environ(), "FAIREDIT_TERMINAL_TEST_SERVER=1", "SHELL=/bin/sh")
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		input.Close()
		if err := cmd.Wait(); err != nil {
			t.Error(err)
		}
	}()

	type reply struct {
		ID           int
		Error, Event string
		Data         struct {
			ID    int
			Chunk []byte
		}
	}
	var requestID int
	send := func(op string, args Args) int {
		requestID++
		if err := writeFrame(input, request{ID: uint64(requestID), Op: op, Args: args}); err != nil {
			t.Fatal(err)
		}
		return requestID
	}
	seen := map[int][]byte{}
	next := func() reply {
		var response reply
		if err := readFrame(output, &response); err != nil {
			t.Fatalf("expected a framed workspace message, got %v", err)
		}
		if response.Error != "" {
			t.Fatal(response.Error)
		}
		if response.Event == "terminal" {
			id := response.Data.ID
			seen[id] = append(seen[id], response.Data.Chunk...)
			send("termAck", Args{Terminal: id})
		}
		return response
	}
	start := func() int {
		id := send("termStart", Args{Cols: 100, Rows: 30})
		for {
			if response := next(); response.ID == id {
				return response.Data.ID
			}
		}
	}
	first, second := start(), start()
	if first == second || first == 0 || second == 0 {
		t.Fatal("expected two independent terminals")
	}
	for _, id := range []int{first, second} {
		text := fmt.Sprintf("FE_SLOT=%d; echo CHECK-$FE_SLOT\n", id)
		if runtime.GOOS == "windows" {
			text = fmt.Sprintf("set \"FE_SLOT=%d\"\recho CHECK-%%FE_SLOT%%\r", id)
		}
		send("termInput", Args{Terminal: id, Text: text})
	}
	marker := func(id int) []byte { return fmt.Appendf(nil, "CHECK-%d", id) }
	for !bytes.Contains(seen[first], marker(first)) || !bytes.Contains(seen[second], marker(second)) {
		next()
	}
	if bytes.Contains(seen[first], marker(second)) || bytes.Contains(seen[second], marker(first)) {
		t.Fatal("terminal output crossed streams")
	}
	closed := send("termClose", Args{Terminal: first})
	for next().ID != closed {
	}
	text := "echo ALIVE-$FE_SLOT\n"
	if runtime.GOOS == "windows" {
		text = "echo ALIVE-%FE_SLOT%\r"
	}
	send("termInput", Args{Terminal: second, Text: text})
	for !bytes.Contains(seen[second], fmt.Appendf(nil, "ALIVE-%d", second)) {
		next()
	}
}
