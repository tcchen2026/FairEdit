package main

import (
	"bytes"
	"io"
	"os"
	"strings"
	"unicode/utf8"
)

// Exact searches use bytes.Index. When needed, the skip table treats only
// ASCII letters as equivalent. It is immutable and shared by all workers.
type bytePattern struct {
	needle   []byte
	fold     bool
	skip     [256]int
	fallback []int
}

func lowerASCII(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func compileBytes(query []byte, sensitive bool) *bytePattern {
	p := &bytePattern{needle: bytes.Clone(query)}
	if sensitive {
		return p
	}
	for i, c := range p.needle {
		c = lowerASCII(c)
		p.needle[i] = c
		if c >= 'a' && c <= 'z' {
			p.fold = true
		}
	}
	if !p.fold {
		return p
	}
	n := len(p.needle)
	for i := range p.skip {
		p.skip[i] = n
	}
	for i, c := range p.needle[:n-1] {
		p.skip[c] = n - 1 - i
		if c >= 'a' && c <= 'z' {
			p.skip[c-32] = n - 1 - i
		}
	}
	// A prefix table bounds the worst case for repetitive input.
	p.fallback = make([]int, n)
	for i, k := 1, 0; i < n; i++ {
		for k > 0 && p.needle[k] != p.needle[i] {
			k = p.fallback[k-1]
		}
		if p.needle[k] == p.needle[i] {
			k++
		}
		p.fallback[i] = k
	}
	return p
}

func (p *bytePattern) index(b []byte) int {
	if !p.fold {
		return bytes.Index(b, p.needle)
	}
	n := len(p.needle)
	if n == 1 {
		c := p.needle[0]
		for i, v := range b {
			if v|32 == c {
				return i
			}
		}
		return -1
	}
	end := n - 1
	budget := len(b)
	for i := end; i < len(b); i += p.skip[b[i]] {
		if lowerASCII(b[i]) != p.needle[end] {
			continue
		}
		start := i - end
		if budget < 0 {
			for j, k := start, 0; j < len(b); j++ {
				c := lowerASCII(b[j])
				for k > 0 && p.needle[k] != c {
					k = p.fallback[k-1]
				}
				if p.needle[k] == c {
					k++
				}
				if k == n {
					return j - end
				}
			}
			return -1
		}
		j := 0
		for j < end && lowerASCII(b[start+j]) == p.needle[j] {
			j++
		}
		if j == end {
			return start
		}
		budget -= j
	}
	return -1
}

func lineCount(b []byte) int {
	n := bytes.Count(b, []byte{'\n'})
	for {
		cr := bytes.IndexByte(b, '\r')
		if cr < 0 {
			return n
		}
		b = b[cr+1:]
		if len(b) == 0 || b[0] != '\n' {
			n++
		}
	}
}

func nextBreak(b []byte) int {
	n := bytes.IndexByte(b, '\n')
	if n < 0 {
		n = len(b)
	}
	if cr := bytes.IndexByte(b[:n], '\r'); cr >= 0 {
		return cr
	}
	return n
}

func previousBreak(b []byte) int {
	n := bytes.LastIndexByte(b, '\n')
	if cr := bytes.LastIndexByte(b[n+1:], '\r'); cr >= 0 {
		return n + 1 + cr
	}
	return n
}

// Columns use UTF-16 code units in Monaco. Only a matching line needs a
// column. Count UTF-8 lead bytes directly, without converting the file.
func byteColumn(b []byte) int {
	column := 1
	for _, c := range b {
		if c&0xc0 != 0x80 {
			column++
		}
		if c >= 0xf0 && c <= 0xf4 {
			column++
		}
	}
	return column
}

func literalHit(path string, block []byte, base int64, at, line, length int) M {
	// A longer line opens in the byte viewer and uses offset instead.
	origin := max(0, at-maxLine)
	start := origin + previousBreak(block[origin:at]) + 1
	if base == 0 && start == 0 && at >= 3 && bytes.HasPrefix(block, boms["UTF-8"]) {
		start = 3
	}
	left := max(start, at-50)
	right := at + nextBreak(block[at:min(len(block), at+180)])
	for left < at && block[left]&0xc0 == 0x80 {
		left++
	}
	for right < len(block) && right > at && block[right]&0xc0 == 0x80 {
		right--
	}
	// Only the small preview is interpreted for display. If it contains
	// non-UTF-8 input, show the printable context nearest the matching bytes.
	match := block[at : at+length]
	if !utf8.Valid(block[left:right]) {
		for left < at && block[left] >= 128 {
			left++
		}
		for i := at - 1; i >= left; i-- {
			if block[i] >= 128 {
				left = i + 1
				break
			}
		}
		for i := at + length; i < right; i++ {
			if block[i] >= 128 {
				right = i
				break
			}
		}
	}
	return M{"path": path, "line": line, "column": byteColumn(block[start:at]), "offset": base + int64(at),
		"text":   strings.TrimSpace(strings.ToValidUTF8(string(block[left:right]), "…")),
		"length": length, "matched": string(match), "columns": byteColumn(match) - 1}
}

const scanBlock = 128 << 10

// Search raw bytes in bounded blocks. Keep a short suffix for split matches
// and cut at a line ending where possible. Even one enormous line is bounded.
func (w *workspace) searchBytes(f *os.File, st os.FileInfo, path string, p *bytePattern, active func() bool, add func(M), buf []byte) bool {
	used, line, reported := 0, 1, 0
	for base := int64(0); base < st.Size() && active(); {
		n := int(min(int64(len(buf)), st.Size()-base))
		if base == 0 {
			used = min(n, sampleSize)
			if _, err := io.ReadFull(f, buf[:used]); err != nil {
				return true
			}
			if binaryHeader(buf[:used]) {
				w.skips.remember(path, st)
				return true
			}
		}
		if _, err := io.ReadFull(f, buf[used:n]); err != nil {
			return true
		}
		b := buf[:n]
		end := len(b)
		last := base+int64(end) >= st.Size()
		if !last {
			end -= max(1, len(p.needle)-1)
			from := max(0, end-maxLine)
			if k := previousBreak(b[from:end]); k >= 0 {
				end = from + k + 1
			}
			if b[end-1] == '\r' && b[end] == '\n' {
				end--
			}
		}
		counted := 0
		for i := 0; i < end && active(); {
			j := p.index(b[i:])
			if j < 0 || i+j >= end {
				break
			}
			at := i + j
			line += lineCount(b[counted:at])
			counted = at
			if line != reported {
				add(literalHit(path, b, base, at, line, len(p.needle)))
				reported = line
			}
			// One result per line. Skip repeated matches on the same line.
			i = at + nextBreak(b[at:end]) + 1
		}
		if last {
			break
		}
		line += lineCount(b[counted:end])
		base += int64(end)
		used = copy(buf, b[end:])
	}
	return false
}
