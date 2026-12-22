package main

import (
	"bytes"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	historyPageSize = 50
	historyLimit    = 1000
	maxFrontier     = 128
	maxComparison   = 128
)

type historyCommit struct {
	ID      string   `json:"id"`
	Parents []string `json:"parents"`
	Author  string   `json:"author"`
	Time    int64    `json:"time"`
	Message string   `json:"message"`
}

// Copy bounded text, never a slice backed by a whole inflated object.
func commitText(b []byte, limit int) string {
	b = bytes.TrimSpace(b)
	s := strings.ToValidUTF8(string(b[:min(len(b), limit+1)]), "�")
	if len(s) <= limit {
		return s
	}
	end := limit - len("…")
	for !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end] + "…"
}

func parseHistoryCommit(id string, raw []byte) (*historyCommit, error) {
	header, message, ok := bytes.Cut(raw, []byte("\n\n"))
	if !ok || len(header) > 128<<10 || !bytes.HasPrefix(header, []byte("tree ")) {
		return nil, errUnsupported
	}
	c := &historyCommit{ID: id, Parents: []string{}, Message: commitText(message, 512)}
	for line := range bytes.SplitSeq(header, []byte("\n")) {
		field, data, _ := bytes.Cut(line, []byte(" "))
		switch string(field) {
		case "parent":
			if _, err := parseID(string(data)); err != nil || len(c.Parents) >= 16 {
				return nil, errUnsupported
			}
			c.Parents = append(c.Parents, strings.ToLower(string(data)))
		case "author":
			if i := bytes.LastIndexByte(data, '<'); i >= 0 {
				c.Author = commitText(data[:i], 96)
			}
		case "committer":
			if i := bytes.LastIndexByte(data, '>'); i >= 0 {
				when, _, _ := bytes.Cut(bytes.TrimSpace(data[i+1:]), []byte(" "))
				if n, err := strconv.ParseInt(string(when), 10, 64); err == nil && n >= 0 && n <= 253402300799 {
					c.Time = n
				}
			}
		}
	}
	return c, nil
}

type gitHistory struct {
	tip             gitTip
	cursor          string
	nodes           map[string]*historyCommit
	seen            map[string]bool
	pending, listed []*historyCommit
	partial         bool
	compared        int
}

// Keep immutable commit summaries between refreshes. Evict stale entries
// when a new walk needs the space. The active walk always fits.
func (h *gitHistory) read(s *store, id string) *historyCommit {
	if c := h.nodes[id]; c != nil {
		return c
	}
	key, err := parseID(id)
	if err != nil {
		return nil
	}
	raw, err := s.object(key, "commit", 0)
	if err != nil {
		return nil
	}
	c, err := parseHistoryCommit(id, raw)
	if err != nil {
		return nil
	}
	if len(h.nodes) >= historyLimit+maxFrontier+maxComparison {
		for old := range h.nodes {
			if !h.seen[old] {
				delete(h.nodes, old)
				break
			}
		}
	}
	h.nodes[id] = c
	return c
}

func (h *gitHistory) enqueue(s *store, id string) {
	if h.seen[id] {
		return
	}
	if len(h.pending) < maxFrontier {
		if c := h.read(s, id); c != nil {
			h.seen[id] = true
			h.pending = append(h.pending, c)
			return
		}
	}
	h.partial = true
}

// Only the tips of unvisited lines of development compete for the next
// row. Ties retain parent order. A merge's shared ancestors appear once.
func (h *gitHistory) next() *historyCommit {
	best := 0
	for i, c := range h.pending {
		if c.Time > h.pending[best].Time {
			best = i
		}
	}
	c := h.pending[best]
	h.pending = append(h.pending[:best], h.pending[best+1:]...)
	return c
}

func (h *gitHistory) page(w *workspace, cursor string) (M, error) {
	tip, err := w.historyTip()
	if err != nil {
		return nil, errUnsupported
	}
	s := &store{w: w, budget: 16 << 20}
	deadline := time.Now().Add(450 * time.Millisecond)
	if cursor == "" {
		*h = gitHistory{tip: tip, nodes: h.nodes, seen: make(map[string]bool), listed: []*historyCommit{}}
		if h.nodes == nil {
			h.nodes = make(map[string]*historyCommit)
		}
		if tip.oid != "" {
			h.enqueue(s, tip.oid)
		}
	} else if cursor != h.cursor || tip != h.tip {
		return nil, errors.New("History changed. Refresh to start again.")
	}
	start := len(h.listed)
	for len(h.pending) > 0 && len(h.listed)-start < historyPageSize {
		c := h.next()
		h.listed = append(h.listed, c)
		if len(h.listed) >= historyLimit {
			break
		}
		for _, parent := range c.Parents {
			h.enqueue(s, parent)
		}
		if time.Now().After(deadline) {
			break
		}
	}
	h.cursor = ""
	if len(h.pending) > 0 && len(h.listed) < historyLimit {
		h.cursor = tip.oid + ":" + strconv.Itoa(len(h.listed))
	}
	upstream := ""
	if tip.upstream != "" {
		upstream = strings.TrimPrefix(tip.tracking, "refs/remotes/")
	}
	return M{"items": h.listed[start:], "cursor": h.cursor, "partial": h.partial,
		"upstream": upstream, "states": h.pushStates(s, deadline)}, nil
}

// A commit is pushed if it is reachable from the one tracking ref. For
// diverged branches, read a small additional slice of the remote side.
// Never infer reachability from timestamps or a row's position in the log.
func (h *gitHistory) pushStates(s *store, deadline time.Time) string {
	if h.tip.upstream == "" {
		return strings.Repeat("?", len(h.listed))
	}
	if h.tip.upstream == h.tip.oid {
		return strings.Repeat("P", len(h.listed))
	}
	pushed := map[string]bool{h.tip.upstream: true}
	queue := []string{h.tip.upstream}
	var boundary []string
	// Do not read past the local page just to compare a shared history.
	frontier := make(map[string]bool, len(h.pending))
	for _, c := range h.pending {
		frontier[c.ID] = true
	}
	extra := min(h.compared+historyPageSize, maxComparison)
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		if frontier[id] {
			boundary = append(boundary, id)
			continue
		}
		c := h.nodes[id]
		if c == nil && h.compared < extra && !time.Now().After(deadline) {
			h.compared++
			c = h.read(s, id)
		}
		if c == nil {
			boundary = append(boundary, id)
			continue
		}
		for _, parent := range c.Parents {
			if !pushed[parent] {
				pushed[parent] = true
				if h.seen[id] && h.nodes[parent] == nil {
					boundary = append(boundary, parent)
				} else {
					queue = append(queue, parent)
				}
			}
		}
	}

	// An unread parent may still lead to a listed commit, unless that
	// commit descends from it. Prove this for every unfinished path.
	descends := make(map[string]int)
	if len(boundary) > 0 && len(boundary) <= 16 {
		children := make(map[string][]string)
		for _, c := range h.nodes {
			for _, p := range c.Parents {
				children[p] = append(children[p], c.ID)
			}
		}
		for _, root := range boundary {
			seen := map[string]bool{root: true}
			queue = []string{root}
			for len(queue) > 0 {
				id := queue[0]
				queue = queue[1:]
				for _, child := range children[id] {
					if !seen[child] {
						seen[child] = true
						descends[child]++
						queue = append(queue, child)
					}
				}
			}
		}
	}
	states := make([]byte, len(h.listed))
	for i, c := range h.listed {
		switch {
		case pushed[c.ID]:
			states[i] = 'P'
		case descends[c.ID] == len(boundary):
			states[i] = 'U'
		default:
			states[i] = '?'
		}
	}
	return string(states)
}
