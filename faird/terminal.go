package main

import (
	"encoding/base64"
	"errors"
	"slices"
	"sync"
)

// The PTY reader never waits for SSH. An attachment has a separate display
// credit window. Offsets are absolute and count raw bytes, including UTF-8
// fragments and terminal control sequences.
const terminalHistory = 2 << 20
const terminalChunk = 8192

type byteHistory struct {
	buf []byte
	end uint64
}

func (h *byteHistory) append(data []byte) {
	if h.buf == nil {
		h.buf = make([]byte, terminalHistory)
	}
	if len(data) > len(h.buf) {
		h.end += uint64(len(data) - len(h.buf))
		data = data[len(data)-len(h.buf):]
	}
	n := copy(h.buf[h.end%uint64(len(h.buf)):], data)
	copy(h.buf, data[n:])
	h.end += uint64(len(data))
}

func (h *byteHistory) read(off uint64, buf []byte) (int, uint64, bool) {
	if off >= h.end {
		return 0, h.end, false
	}
	size := uint64(len(h.buf))
	lost := h.end-off > size
	if lost {
		off = h.end - size
	}
	dst := buf[:min(uint64(len(buf)), h.end-off)]
	n := copy(dst, h.buf[off%size:])
	copy(dst[n:], h.buf)
	return len(dst), off + uint64(len(dst)), lost
}

type displayLink struct {
	w          *workspace
	credit     chan struct{}
	pulse      chan struct{}
	stop       chan struct{}
	notifyExit bool // protected by the terminal mutex
}

func (l *displayLink) wake() {
	select {
	case l.pulse <- struct{}{}:
	default:
	}
}

type terminal struct {
	process *shellProcess
	once    sync.Once
	mu      sync.Mutex
	history byteHistory
	link    *displayLink
	exited  bool
	panel   bool
}
type terminals struct {
	mu   sync.Mutex
	next int
	tabs map[int]*terminal
}

// Only IDs and layout cross devices. Each new view subscribes separately
// using the regular replay and acknowledgement protocol.
type terminalView struct {
	ID    int  `json:"id"`
	Panel bool `json:"panel"`
}

func (ts *terminals) views() []terminalView {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	views := make([]terminalView, 0, len(ts.tabs))
	for id, t := range ts.tabs {
		views = append(views, terminalView{id, t.panel})
	}
	slices.SortFunc(views, func(a, b terminalView) int { return a.ID - b.ID })
	return views
}

func terminalDimensions(a Args) (cols, rows int) {
	return min(1000, max(8, a.Cols)), min(500, max(2, a.Rows))
}

func (ts *terminals) start(w *workspace, a Args) (M, error) {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	select {
	case <-w.done:
		return nil, errors.New("workspace disconnected")
	default:
	}
	panel := a.Kind == "panel"
	used := 0
	for _, other := range ts.tabs {
		if other.panel == panel {
			used++
		}
	}
	if (panel && used != 0) || (!panel && used >= 5) {
		return nil, errors.New("terminal limit reached")
	}
	if ts.tabs == nil {
		ts.tabs = make(map[int]*terminal)
	}
	process, err := startShell(w.base, a)
	if err != nil {
		return nil, err
	}
	ts.next++
	id := ts.next
	t := &terminal{process: process, panel: panel}
	ts.tabs[id] = t
	result, err := ts.bind(w, t, id, 0)
	go t.drain()
	return result, err
}

func (t *terminal) drain() {
	data := make([]byte, terminalChunk)
	for {
		n, err := t.process.output.Read(data)
		if n > 0 {
			t.mu.Lock()
			t.history.append(data[:n])
			if t.link != nil {
				t.link.wake()
			}
			t.mu.Unlock()
		}
		if err != nil {
			break
		}
	}
	t.end()
	t.process.wait()
	t.mu.Lock()
	t.exited = true
	if t.link != nil {
		t.link.wake()
	}
	t.mu.Unlock()
}

func (ts *terminals) resume(w *workspace, a Args) (M, error) {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	select {
	case <-w.done:
		return nil, errors.New("workspace disconnected")
	default:
	}
	t := ts.tabs[a.Terminal]
	if t == nil {
		return nil, errors.New("terminal exited")
	}
	return ts.bind(w, t, a.Terminal, a.Sequence)
}

// Caller holds ts.mu. A terminal has at most one stream consumer.
func (ts *terminals) bind(w *workspace, t *terminal, id int, offset uint64) (M, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if offset > t.history.end {
		return nil, errors.New("invalid terminal position")
	}
	if t.link != nil {
		close(t.link.stop)
	}
	l := &displayLink{w: w, credit: make(chan struct{}, 8), pulse: make(chan struct{}, 1), stop: make(chan struct{})}
	t.link = l
	go ts.stream(t, id, l, offset)
	return M{"id": id, "shell": t.process.path, "sequence": t.history.end}, nil
}

func (ts *terminals) stream(t *terminal, id int, l *displayLink, offset uint64) {
	// Only this pump can order an exit after the last chunk. Detaching or
	// replacing a link must not end the shell in the next view.
	defer func() {
		t.mu.Lock()
		notify := l.notifyExit
		t.mu.Unlock()
		if notify {
			l.w.event("termExit", M{"id": id})
		}
	}()
	buf := make([]byte, terminalChunk)
	for {
		t.mu.Lock()
		n, end, lost := t.history.read(offset, buf)
		exited := t.exited
		t.mu.Unlock()
		if n == 0 {
			if exited {
				ts.mu.Lock()
				t.mu.Lock()
				if t.link == l {
					delete(ts.tabs, id)
					t.link = nil
					l.notifyExit = true
				}
				t.mu.Unlock()
				ts.mu.Unlock()
				return
			}
			select {
			case <-l.stop:
				return
			case <-l.pulse:
			}
			continue
		}
		select {
		case l.credit <- struct{}{}:
		case <-l.stop:
			return
		}
		msg := M{"id": id, "chunk": base64.StdEncoding.EncodeToString(buf[:n]), "sequence": end, "truncated": lost}
		select {
		case l.w.output <- M{"id": 0, "event": "terminal", "data": msg}:
		case <-l.stop:
			return
		case <-l.w.done:
			return
		}
		offset = end
	}
}

func (ts *terminals) detach(w *workspace) {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	for _, t := range ts.tabs {
		t.mu.Lock()
		if t.link != nil && t.link.w == w {
			close(t.link.stop)
			t.link = nil
		}
		t.mu.Unlock()
	}
}

func (t *terminal) end() {
	t.once.Do(t.process.stop)
}

func (ts *terminals) closeAll() {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	for _, t := range ts.tabs {
		t.end()
	}
}

func (ts *terminals) command(w *workspace, op string, a Args) error {
	ts.mu.Lock()
	t := ts.tabs[a.Terminal]
	if t == nil {
		ts.mu.Unlock()
		// The final render callback may race an explicit close or shell exit.
		if op == "termAck" {
			return nil
		}
		return errors.New("terminal exited")
	}
	t.mu.Lock()
	l := t.link
	if op == "termClose" && l != nil && l.w == w {
		// A renderer that has just been disposed will never acknowledge
		// the remaining chunks. Release its slot even at zero credit.
		delete(ts.tabs, a.Terminal)
		t.link = nil
		l.notifyExit = true
		close(l.stop)
	}
	t.mu.Unlock()
	ts.mu.Unlock()
	if l == nil || l.w != w {
		return errors.New("terminal detached")
	}
	switch op {
	case "termInput":
		if len(a.Text) > 1<<20 {
			return errors.New("paste exceeds 1 MiB")
		}
		_, err := t.process.input.Write([]byte(a.Text))
		return err
	case "termResize":
		return t.process.resize(a)
	case "termAck":
		select {
		case <-l.credit:
		default:
		}
	case "termClose":
		t.end()
	}
	return nil
}
