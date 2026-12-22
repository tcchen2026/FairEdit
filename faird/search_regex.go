package main

import (
	"regexp"
	"regexp/syntax"
)

// The Match Case switch concerns ASCII only. Let Go parse all escapes,
// groups and character classes first. An explicit (?i) keeps Go's semantics.
func compileRegex(query string, sensitive bool) (*regexp.Regexp, error) {
	if sensitive {
		return regexp.Compile(query)
	}
	parsed, err := syntax.Parse(query, syntax.Perl)
	if err != nil {
		return nil, err
	}
	addASCIICase(parsed)
	return regexp.Compile(parsed.String())
}

func addASCIICase(re *syntax.Regexp) {
	for _, child := range re.Sub {
		addASCIICase(child)
	}
	if re.Flags&syntax.FoldCase != 0 {
		return
	}
	switch re.Op {
	case syntax.OpLiteral:
		var parts []*syntax.Regexp
		for _, r := range re.Rune {
			if 'a' <= r && r <= 'z' || 'A' <= r && r <= 'Z' {
				lo := r | 32
				parts = append(parts, &syntax.Regexp{Op: syntax.OpCharClass, Rune: []rune{lo - 32, lo - 32, lo, lo}})
			} else {
				parts = append(parts, &syntax.Regexp{Op: syntax.OpLiteral, Rune: []rune{r}})
			}
		}
		*re = syntax.Regexp{Op: syntax.OpConcat, Sub: parts}
	case syntax.OpCharClass:
		// The parser stores inclusive, sorted range pairs, even for [^...].
		ranges := re.Rune
		var ascii [128]bool
		var rest []rune
		for i := 0; i < len(ranges); i += 2 {
			lo, hi := ranges[i], ranges[i+1]
			for r := lo; r <= hi && r < 128; r++ {
				ascii[r] = true
			}
			if hi >= 128 {
				rest = append(rest, max(lo, 128), hi)
			}
		}
		inverse := len(ranges) > 0 && ranges[0] == 0 && ranges[len(ranges)-1] == 0x10ffff
		for upper := 'A'; upper <= 'Z'; upper++ {
			if ascii[upper] != ascii[upper+32] {
				ascii[upper], ascii[upper+32] = !inverse, !inverse
			}
		}
		re.Rune = nil
		for i := 0; i < len(ascii); i++ {
			if !ascii[i] {
				continue
			}
			start := i
			for i+1 < len(ascii) && ascii[i+1] {
				i++
			}
			re.Rune = append(re.Rune, rune(start), rune(i))
		}
		if ascii[127] && len(rest) > 0 && rest[0] == 128 {
			re.Rune[len(re.Rune)-1] = rest[1]
			rest = rest[2:]
		}
		re.Rune = append(re.Rune, rest...)
	}
}
