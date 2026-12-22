package main

import (
	"bytes"
	"strings"
	"time"
)

// The worker sends only changed lines and a little surrounding context.
// These limits also bound the rows rendered for a single expanded file.
const (
	patchContext = 3
	patchRows    = 400
	patchBytes   = 80 << 10
)

type patchHunk struct {
	Old  int    `json:"old"`
	New  int    `json:"new"`
	Text string `json:"text"`
}

type patchPage []patchHunk

// Keep a final unterminated line distinct from the same line ending in LF.
func patchLines(text string) []string {
	if text == "" {
		return nil
	}
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	lines := strings.SplitAfter(text, "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// Myers' shortest edit script. Store only reachable diagonals, with a fixed
// distance limit. A difficult comparison must never hold up other requests.
func editScript(a, b []string, limit int, deadline time.Time) ([]byte, bool) {
	n, m := len(a), len(b)
	if n == 0 || m == 0 {
		return append(bytes.Repeat([]byte{'-'}, n), bytes.Repeat([]byte{'+'}, m)...), true
	}
	if n-m > limit || m-n > limit {
		return nil, false
	}
	// For distance d, cell i has diagonal 2*i-d. Record which side won
	// implicitly in the preceding row so backtracking uses the same tie break.
	down := func(prev []int, i int) bool {
		return i == 0 || (i < len(prev) && prev[i-1] < prev[i])
	}
	trace := make([][]int, 0, limit+1)
	for d := 0; d <= min(limit, n+m); d++ {
		if time.Now().After(deadline) {
			return nil, false
		}
		row := make([]int, d+1)
		for i := range row {
			x := 0
			if d > 0 {
				prev := trace[d-1]
				if down(prev, i) {
					x = prev[i]
				} else {
					x = prev[i-1] + 1
				}
			}
			y := x - (2*i - d)
			for x < n && y < m && a[x] == b[y] {
				x++
				y++
			}
			row[i] = x
			if x != n || y != m {
				continue
			}
			result := make([]byte, 0, n+m)
			for level := d; level > 0; level-- {
				prev := trace[level-1]
				insert := down(prev, i)
				if !insert {
					i--
				}
				px := prev[i]
				py := px - (2*i - level + 1)
				for x > px && y > py {
					result = append(result, ' ')
					x--
					y--
				}
				if insert {
					result = append(result, '+')
				} else {
					result = append(result, '-')
				}
				x, y = px, py
			}
			result = append(result, bytes.Repeat([]byte{' '}, x)...)
			for i, j := 0, len(result)-1; i < j; i, j = i+1, j-1 {
				result[i], result[j] = result[j], result[i]
			}
			return result, true
		}
		trace = append(trace, row)
	}
	return nil, false
}

// Trim the unchanged ends before searching. If an explicit comparison is
// too expensive, show the whole changed span as a replacement and label it.
func linePatch(a, b []string, full bool, deadline time.Time) (pages []patchPage, added, removed int, coarse bool) {
	start := 0
	for start < len(a) && start < len(b) && a[start] == b[start] {
		start++
	}
	endA, endB := len(a), len(b)
	for endA > start && endB > start && a[endA-1] == b[endB-1] {
		endA--
		endB--
	}
	if start == endA && start == endB {
		return nil, 0, 0, false
	}
	distance := 400
	if full {
		distance = 1400
	}
	ops, ok := editScript(a[start:endA], b[start:endB], distance, deadline)
	if !ok {
		if !full {
			return nil, 0, 0, true
		}
		coarse = true
		ops = append(bytes.Repeat([]byte{'-'}, endA-start), bytes.Repeat([]byte{'+'}, endB-start)...)
	}
	before := min(start, patchContext)
	ops = append(bytes.Repeat([]byte{' '}, before), ops...)
	ops = append(ops, bytes.Repeat([]byte{' '}, min(len(a)-endA, patchContext))...)
	added = bytes.Count(ops, []byte{'+'})
	removed = bytes.Count(ops, []byte{'-'})
	if !full && added+removed > patchRows {
		return nil, added, removed, false
	}
	x, y := start-before, start-before
	var page patchPage
	var hunk patchHunk
	var text strings.Builder
	rows, size := 0, 0
	flush := func() {
		if text.Len() != 0 {
			hunk.Text = text.String()
			page = append(page, hunk)
			text.Reset()
		}
	}
	for i := 0; i < len(ops); {
		run := i + 1
		for run < len(ops) && ops[run] == ops[i] {
			run++
		}
		skip := ops[i] == ' ' && run-i > 2*patchContext
		skipAt := i + patchContext
		for i < run {
			if skip && i == skipAt {
				flush()
				n := run - i - patchContext
				i, x, y = i+n, x+n, y+n
			}
			kind := ops[i]
			var line string
			if kind == '+' {
				line = b[y]
			} else {
				line = a[x]
			}
			if rows >= patchRows || size+len(line)+4 > patchBytes {
				if !full {
					return nil, added, removed, false
				}
				flush()
				pages = append(pages, page)
				page, rows, size = nil, 0, 0
			}
			if text.Len() == 0 {
				hunk = patchHunk{Old: x + 1, New: y + 1}
			}
			text.WriteByte(kind)
			text.WriteString(line)
			if !strings.HasSuffix(line, "\n") {
				text.WriteString("\n\\\n")
				size += 3
			}
			rows++
			size += len(line) + 1
			if kind != '+' {
				x++
			}
			if kind != '-' {
				y++
			}
			i++
		}
	}
	flush()
	return append(pages, page), added, removed, coarse
}
