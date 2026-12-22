package main

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	slashpath "path"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

func (w *workspace) cancelSearch(token string) {
	w.searchMu.Lock()
	defer w.searchMu.Unlock()
	if s := w.search; s != nil && (token == "" || token == s.args.Token) {
		s.stop()
		w.search = nil
	}
}

func (w *workspace) prepareSearch(a Args) *searchRun {
	w.searchMu.Lock()
	defer w.searchMu.Unlock()
	if w.search != nil {
		w.search.stop()
	}
	ctx, stop := context.WithTimeout(context.Background(), 45*time.Second)
	s := &searchRun{ctx: ctx, stop: stop, w: w, args: a}
	if w.disconnected() {
		stop()
	} else {
		w.search = s
	}
	return s
}

type searchRun struct {
	stop                       context.CancelFunc
	ctx                        context.Context
	w                          *workspace
	args                       Args
	pattern                    *bytePattern
	re                         *regexp.Regexp
	matches                    chan M
	scanned, skipped, excluded atomic.Int64
}

func (s *searchRun) finish() {
	s.stop()
	s.w.searchMu.Lock()
	if s.w.search == s {
		s.w.search = nil
	}
	s.w.searchMu.Unlock()
}

func (s *searchRun) start() error {
	if !s.active() {
		s.finish()
		return nil
	}
	if err := s.compile(); err != nil {
		s.finish()
		return err
	}
	// Give cancelled workers a short grace period to release their slots.
	// A slow filesystem must not tie up the request pool indefinitely.
	select {
	case s.w.searchSlots <- struct{}{}:
		if s.active() {
			s.matches = make(chan M, 32)
			go s.run()
			return nil
		}
		<-s.w.searchSlots
	case <-s.ctx.Done():
	case <-time.After(250 * time.Millisecond):
		s.finish()
		return errors.New("previous search is stopping")
	}
	s.finish()
	return nil
}

func (s *searchRun) compile() error {
	a := s.args
	if gitPath(s.w.base) {
		return errors.New("Search excludes Git metadata")
	}
	if len(a.Query) == 0 || len(a.Query) > 1024 {
		return errors.New("invalid search length")
	}
	switch {
	case a.Regex:
		if a.Encoding != "" && a.Encoding != "UTF-8" && a.Encoding != "auto" {
			return errors.New("unsupported search encoding")
		}
		var err error
		s.re, err = compileRegex(a.Query, a.CaseSensitive)
		if err != nil {
			return err
		}
	case a.Hex:
		raw, err := hex.DecodeString(strings.Join(strings.Fields(a.Query), ""))
		if err != nil || len(raw) == 0 {
			return errors.New("Enter hex byte pairs, for example 46 61 69 72")
		}
		s.pattern = compileBytes(raw, true)
	default:
		s.pattern = compileBytes([]byte(a.Query), a.CaseSensitive)
	}
	return nil
}

func (s *searchRun) active() bool { return s.ctx.Err() == nil }
func (s *searchRun) add(hit M) {
	select {
	case s.matches <- hit:
	case <-s.ctx.Done():
	}
}

// Only this goroutine emits result batches. Flush the first hit immediately,
// then amortize IPC overhead. Never let an abandoned job acquire new workers.
func (s *searchRun) run() {
	defer s.finish()
	defer func() { <-s.w.searchSlots }()
	go func() {
		s.scan()
		close(s.matches)
	}()
	tick := time.NewTicker(80 * time.Millisecond)
	defer tick.Stop()
	count := 0
	batch := make([]M, 0, 32)
	last := time.Now()
	emit := func(done bool) {
		data := M{
			"token": s.args.Token, "items": batch, "done": done,
			"scanned": s.scanned.Load(), "skipped": s.skipped.Load(), "excluded": s.excluded.Load(),
			"partial": !s.active() || count >= 1000,
		}
		// A slow SSH writer must not pin a cancelled job in the output queue.
		select {
		case s.w.output <- M{"id": 0, "event": "search", "data": data}:
		case <-s.ctx.Done():
			if done && s.ctx.Err() == context.DeadlineExceeded {
				s.w.event("search", data)
			}
		}
		batch = make([]M, 0, 32)
		last = time.Now()
	}
	for {
		select {
		case h, ok := <-s.matches:
			if !ok {
				emit(true)
				return
			}
			count++
			batch = append(batch, h)
			if count >= 1000 {
				emit(true)
				s.stop()
				for range s.matches {
				}
				return
			}
			if count == 1 || len(batch) == cap(batch) {
				emit(false)
			}
		case <-tick.C:
			if len(batch) > 0 || time.Since(last) >= 300*time.Millisecond {
				emit(false)
			}
		case <-s.ctx.Done():
			emit(true)
			for range s.matches {
			}
			return
		}
	}
}

func (s *searchRun) scan() {
	if !s.active() {
		return
	}
	if s.args.Kind == "name" {
		s.walk(".", 0, func(path string) {
			s.scanned.Add(1)
			if (s.pattern != nil && s.pattern.index([]byte(path)) >= 0) || (s.re != nil && s.re.MatchString(path)) {
				s.add(M{"path": path})
			}
		})
		return
	}
	workers := max(1, min(4, runtime.GOMAXPROCS(0)/2, s.w.maxDepth/4))
	queue := make(chan string, workers*4)
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			parent := searchFolder{maxSize: s.args.MaxFileSize}
			defer parent.close()
			buf := make([]byte, scanBlock)
			for path := range queue {
				if !s.active() {
					return
				}
				if s.file(&parent, path, buf) {
					s.skipped.Add(1)
				}
				s.scanned.Add(1)
			}
		}()
	}
	s.walk(".", 0, func(path string) {
		if binaryExtension(path) {
			s.excluded.Add(1)
			return
		}
		select {
		case queue <- path:
		case <-s.ctx.Done():
		}
	})
	close(queue)
	wg.Wait()
}

func (s *searchRun) file(parent *searchFolder, path string, buf []byte) bool {
	f, st, skip := parent.file(s.w, path, s.re != nil && s.args.Encoding == "auto")
	if f == nil {
		return skip
	}
	defer f.Close()
	if s.pattern != nil {
		return s.w.searchBytes(f, st, path, s.pattern, s.active, s.add, buf)
	}
	return searchText(f, path, s.re, s.active, s.add, buf[:searchBuffer], s.args.Encoding)
}

func (s *searchRun) walk(path string, depth int, visit func(string)) {
	if depth > s.w.maxDepth || len(path) > 4096 {
		s.skipped.Add(1)
		return
	}
	dir, err := s.w.open(path, true)
	if err != nil {
		s.skipped.Add(1)
		return
	}
	defer dir.Close()
	for s.active() {
		entries, err := dir.ReadDir(128)
		for _, ent := range entries {
			if !s.active() {
				return
			}
			item := directoryEntry(ent)
			name := item.Name
			if item.Blocked || strings.EqualFold(name, ".git") || !utf8.ValidString(name) || (item.Dir && noisy(name)) {
				s.excluded.Add(1)
				continue
			}
			p := slashpath.Join(path, name)
			if item.Dir {
				s.walk(p, depth+1, visit)
			} else {
				visit(p)
			}
		}
		if err != nil {
			if err != io.EOF {
				s.skipped.Add(1)
			}
			return
		}
	}
}
