package main

import (
	"bytes"
	"errors"
	"fmt"
	"math"
	"strings"
	uc "unicode"
	"unicode/utf8"

	"github.com/saintfish/chardet"
	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/korean"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/transform"
)

const sampleSize = 16 << 10
const maxLine = 16 << 10
const editableSize = 2 << 20
const maxLines = 60000

var codecs = map[string]encoding.Encoding{
	"UTF-8":        encoding.Nop,
	"UTF-16LE":     unicode.UTF16(unicode.LittleEndian, unicode.IgnoreBOM),
	"UTF-16BE":     unicode.UTF16(unicode.BigEndian, unicode.IgnoreBOM),
	"GB18030":      simplifiedchinese.GB18030,
	"Big5":         traditionalchinese.Big5,
	"Shift_JIS":    japanese.ShiftJIS,
	"EUC-JP":       japanese.EUCJP,
	"EUC-KR":       korean.EUCKR,
	"Windows-1252": charmap.Windows1252,
	"Windows-1251": charmap.Windows1251,
	"ISO-8859-1":   charmap.ISO8859_1,
	"ISO-8859-2":   charmap.ISO8859_2,
	"KOI8-R":       charmap.KOI8R,
}
var boms = map[string][]byte{"UTF-8": {0xef, 0xbb, 0xbf}, "UTF-16LE": {0xff, 0xfe}, "UTF-16BE": {0xfe, 0xff}}

type guess struct {
	name, reason string
	bom          int
}

func validPrefix(b []byte, partial bool) bool {
	for len(b) > 0 {
		if partial && len(b) < utf8.UTFMax && !utf8.FullRune(b) {
			return true
		}
		r, n := utf8.DecodeRune(b)
		if r == utf8.RuneError && n == 1 {
			return false
		}
		b = b[n:]
	}
	return true
}

func binarySignature(b []byte) bool {
	if raster(b) != "" {
		return true
	}
	for _, sig := range []string{
		"\x7fELF", "\x00asm", "\xca\xfe\xba\xbe", "SQLite format 3\x00", "%PDF-",
		"II*\x00", "MM\x00*",
		"PK\x03\x04", "PK\x05\x06", "\x1f\x8b\x08", "\xfd7zXZ\x00", "7z\xbc\xaf\x27\x1c", "Rar!\x1a\x07", "\x28\xb5\x2f\xfd",
		"OggS\x00", "fLaC", "wOFF", "wOF2", "\x00\x00\xfe\xff", "\xff\xfe\x00\x00",
	} {
		if bytes.HasPrefix(b, []byte(sig)) {
			return true
		}
	}
	if len(b) >= 12 && string(b[:4]) == "RIFF" {
		switch string(b[8:12]) {
		case "WAVE", "AVI ":
			return true
		}
	}
	return false
}

// A bounded classifier. Text takes the fast path, the statistical detector
// only sees ambiguous legacy input. The user can always reopen explicitly.
func sniff(b []byte, partial bool) guess {
	if binarySignature(b) {
		return guess{"Binary", "File signature", 0}
	}
	for name, p := range boms {
		if bytes.HasPrefix(b, p) {
			return guess{name, "Byte order mark", len(p)}
		}
	}
	if len(b) == 0 {
		return guess{"UTF-8", "Empty file", 0}
	}
	var freq [256]int
	var zeros [2]int
	bad := 0
	for i, v := range b {
		freq[v]++
		if v == 0 {
			zeros[i%2]++
		}
		if v < 32 && v != '\n' && v != '\r' && v != '\t' && v != '\f' {
			bad++
		}
	}
	n := len(b)
	if n >= 6 && freq[0] > 0 {
		for i, name := range []string{"UTF-16BE", "UTF-16LE"} {
			if zeros[i]*8 >= n && zeros[1-i]*60 < n && (bad-freq[0])*25 < n {
				return guess{name, "Alternating zero bytes", 0}
			}
		}
	}
	if freq[0] > 0 || bad*25 > n {
		return guess{"Binary", "Control bytes", 0}
	}
	if validPrefix(b, partial) {
		return guess{"UTF-8", "Valid UTF-8", 0}
	}
	entropy := 0.0
	for _, num := range freq {
		if num > 0 {
			p := float64(num) / float64(n)
			entropy -= p * math.Log2(p)
		}
	}
	if n > 512 && entropy > 7.45 {
		return guess{"Binary", "High byte entropy", 0}
	}
	// Normalize the detector's IANA aliases before ranking. Short samples
	// often tie, so use consistent script evidence and a stable tie order.
	candidates, _ := chardet.NewTextDetector().DetectAll(b)
	scores := map[string]int{}
	for _, c := range candidates {
		key := strings.NewReplacer("-", "", "_", "").Replace(strings.ToLower(c.Charset))
		scores[key] = c.Confidence
	}
	best, high := guess{"Windows-1252", "Low confidence, choose an encoding if needed", 0}, 0
	for _, name := range []string{"GB18030", "Big5", "Shift_JIS", "EUC-JP", "EUC-KR", "Windows-1252", "ISO-8859-1", "Windows-1251", "KOI8-R", "ISO-8859-2"} {
		key := strings.NewReplacer("-", "", "_", "").Replace(strings.ToLower(name))
		score := scores[key]
		if score == 0 {
			continue
		}
		decoded, _ := codecs[name].NewDecoder().Bytes(b)
		if partial {
			decoded = bytes.TrimSuffix(decoded, []byte("�"))
		}
		if bytes.Contains(decoded, []byte("�")) {
			continue
		}
		total, han, kana, hangul := 0, 0, 0, 0
		for _, r := range string(decoded) {
			if r < 128 {
				continue
			}
			total++
			switch {
			case uc.Is(uc.Han, r):
				han++
			case uc.Is(uc.Hiragana, r) || r >= 0x30a0 && r < 0x3100:
				kana++
			case uc.Is(uc.Hangul, r):
				hangul++
			}
		}
		if total >= 2 {
			switch name {
			case "GB18030", "Big5":
				score += 30 * han / total
				if name == "Big5" {
					// Big5 also uses printable ASCII as trail bytes.
					for i := 0; i+1 < len(b); i++ {
						if b[i] >= 0xa1 && b[i] <= 0xf9 && b[i+1] >= 0x40 && b[i+1] <= 0x7e {
							score += 5
							break
						}
					}
				}
			case "EUC-KR":
				score += 30 * hangul / total
			case "Shift_JIS", "EUC-JP":
				score += 45 * kana / total
			}
		}
		if score > high {
			high = score
			best = guess{name, fmt.Sprintf("Statistical estimate · detector confidence %d/100", scores[key]), 0}
		}
	}
	return best
}

func decode(b []byte, g guess) (string, bool) {
	if g.name == "UTF-8" {
		return strings.ToValidUTF8(string(b[g.bom:]), "�"), utf8.Valid(b[g.bom:])
	}
	dec := codecs[g.name]
	if dec == nil {
		return "", false
	}
	s, _, err := transform.String(dec.NewDecoder(), string(b[g.bom:]))
	if err != nil {
		return s, false
	}
	back, _, err := transform.String(dec.NewEncoder(), s)
	return s, err == nil && back == string(b[g.bom:])
}

func encode(s string, g guess) ([]byte, error) {
	enc := codecs[g.name]
	if enc == nil {
		return nil, errors.New("unknown encoding")
	}
	body, _, err := transform.String(enc.NewEncoder(), s)
	if err != nil {
		return nil, errors.New("this encoding cannot represent a character in your edit")
	}
	if g.bom != 0 {
		body = string(boms[g.name]) + body
	}
	check, ok := decode([]byte(body), g)
	if !ok || check != s {
		return nil, errors.New("encoding conversion would lose data")
	}
	return []byte(body), nil
}

func overBudget(b []byte, charset string) bool {
	unit, low := 1, 0
	if strings.HasPrefix(charset, "UTF-16") {
		unit = 2
		if charset == "UTF-16BE" {
			low = 1
		}
	}
	start, lines := 0, 1
	for i := 0; i+unit <= len(b); i += unit {
		c := b[i+low]
		if (c == 10 || c == 13) && (unit == 1 || b[i+1-low] == 0) {
			start = i + unit
			if c == 10 || i+unit+low >= len(b) || b[i+unit+low] != 10 {
				lines++
			}
			if lines > maxLines {
				return true
			}
		}
		if i+unit-start > maxLine {
			return true
		}
	}
	return false
}
