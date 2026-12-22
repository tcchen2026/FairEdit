package main

// Read commit, tree and blob objects directly. Untrusted object sizes never determine
// an allocation without a bound. This worker has no transport or git helpers.
import (
	"bufio"
	"bytes"
	"compress/zlib"
	"crypto/sha1"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	slashpath "path"
	"strconv"
	"strings"
	"unicode/utf8"
)

var errUnsupported = errors.New("unsupported or oversized Git metadata")
var errBlobLarge = errors.New("Git blob exceeds the comparison limit")
var errDeferBlob = errors.New("Git blob requires explicit expansion")
var order = binary.BigEndian

const maxObject = 4 << 20

type objectID = [20]byte
type gitEntry struct {
	ID     objectID
	mode   uint32
	stages uint8
	skip   bool
}
type tree map[string]gitEntry
type store struct {
	w         *workspace
	packs     []string
	budget    int
	blobLimit int
}

func (w *workspace) smallFile(p string, limit int64) ([]byte, error) {
	f, err := w.open(p, false)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() > limit {
		return nil, errUnsupported
	}
	return readRange(f, 0, st.Size())
}

func parseID(name string) (objectID, error) {
	id := objectID{}
	if len(name) != 40 {
		return id, errUnsupported
	}
	_, err := hex.Decode(id[:], []byte(name))
	return id, err
}

// Return the resolved name, revision and ref to watch. A newly created branch
// can have a HEAD but no commit yet.
func (w *workspace) head() (name, oid, ref string, err error) {
	b, err := w.smallFile(".git/HEAD", 4096)
	if err != nil {
		return
	}
	s := strings.TrimSpace(string(b))
	if !strings.HasPrefix(s, "ref: ") {
		_, err = parseID(s)
		return s[:min(len(s), 9)], s, "", err
	}
	ref = strings.TrimPrefix(s, "ref: ")
	if !strings.HasPrefix(ref, "refs/heads/") || !w.allowed(ref) {
		return "", "", "", errUnsupported
	}
	name = strings.TrimPrefix(ref, "refs/heads/")
	oid, err = w.readRef(ref)
	return
}

func (w *workspace) readRef(ref string) (oid string, err error) {
	if !w.allowed(ref) || (!strings.HasPrefix(ref, "refs/heads/") && !strings.HasPrefix(ref, "refs/remotes/")) {
		return "", errUnsupported
	}
	b, err := w.smallFile(".git/"+ref, 256)
	if err == nil {
		oid = strings.TrimSpace(string(b))
	} else if errors.Is(err, os.ErrNotExist) {
		b, err = w.smallFile(".git/packed-refs", maxObject)
		if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
		if err != nil {
			return
		}
		for line := range bytes.SplitSeq(b, []byte("\n")) {
			if len(line) == 41+len(ref) && line[40] == ' ' && string(line[41:]) == ref {
				oid = string(line[:40])
				break
			}
		}
	} else {
		return
	}
	if oid != "" {
		_, err = parseID(oid)
	}
	return
}

// Offer manual expansion only if the input can fit the larger budget.
func checkBlobSize(size uint64, limit int) error {
	if limit == 0 || size <= uint64(limit) {
		return nil
	}
	if size > editableSize {
		return errBlobLarge
	}
	return errDeferBlob
}

func (s *store) expand(r io.Reader, loose bool) ([]byte, error) {
	z, err := zlib.NewReader(r)
	if err != nil {
		return nil, err
	}
	defer z.Close()
	r = z
	limit := maxObject
	if s.blobLimit > 0 {
		if loose {
			// Check the declared size before inflating the body. The complete
			// header, actual size and object ID are still checked on success.
			reader := bufio.NewReaderSize(z, 64)
			prefix, _ := reader.Peek(64)
			header, _, ok := bytes.Cut(prefix, []byte{0})
			size, err := strconv.ParseUint(strings.TrimPrefix(string(header), "blob "), 10, 64)
			if !ok || err != nil {
				return nil, errUnsupported
			}
			if err := checkBlobSize(size, s.blobLimit); err != nil {
				return nil, err
			}
			r = reader
		}
		limit = min(limit, s.blobLimit+64) // Allow room for the loose object header.
	}
	data, err := io.ReadAll(io.LimitReader(r, int64(limit)+1))
	s.budget -= len(data) + 512
	if len(data) > limit || s.budget < 0 {
		return nil, errUnsupported
	}
	return data, err
}

func (s *store) object(id objectID, kind string, depth int) ([]byte, error) {
	if depth > 32 || s.budget <= 0 {
		return nil, errUnsupported
	}
	name := hex.EncodeToString(id[:])
	f, err := s.w.open(".git/objects/"+name[:2]+"/"+name[2:], false)
	var body []byte
	if err == nil {
		raw, e := s.expand(f, true)
		f.Close()
		if e != nil {
			return nil, e
		}
		head, payload, ok := bytes.Cut(raw, []byte{0})
		if !ok || string(head) != kind+" "+strconv.Itoa(len(payload)) {
			return nil, errUnsupported
		}
		body = payload
	} else if errors.Is(err, os.ErrNotExist) {
		body, err = s.fromPack(id, kind, depth)
		if err != nil {
			return nil, err
		}
	} else {
		return nil, err
	}
	h := sha1.New()
	fmt.Fprintf(h, "%s %d%c", kind, len(body), 0)
	h.Write(body)
	if !bytes.Equal(h.Sum(nil), id[:]) {
		return nil, errUnsupported
	}
	return body, nil
}

// A v2 pack index has a fixed fan-out table followed by sorted object IDs.
func packOffset(file *os.File, id objectID) (int64, error) {
	var hdr [8 + 256*4]byte
	if _, err := file.ReadAt(hdr[:], 0); err != nil || string(hdr[:4]) != "\xfftOc" || order.Uint32(hdr[4:]) != 2 {
		return 0, errUnsupported
	}
	count := func(i int) int64 { return int64(order.Uint32(hdr[8+i*4:])) }
	lo, hi, n := int64(0), count(int(id[0])), count(255)
	if id[0] > 0 {
		lo = count(int(id[0]) - 1)
	}
	if hi > n || lo > hi {
		return 0, errUnsupported
	}
	base := int64(len(hdr))
	for lo < hi {
		mid := (hi + lo) / 2
		var candidate objectID
		if _, e := file.ReadAt(candidate[:], base+mid*20); e != nil {
			return 0, e
		}
		diff := bytes.Compare(candidate[:], id[:])
		if diff < 0 {
			lo = mid + 1
			continue
		}
		if diff > 0 {
			hi = mid
			continue
		}
		var b [8]byte
		if _, e := file.ReadAt(b[:4], base+n*24+mid*4); e != nil {
			return 0, e
		}
		offset := order.Uint32(b[:4])
		if offset < 1<<31 {
			return int64(offset), nil
		}
		if _, e := file.ReadAt(b[:], base+n*28+int64(offset&0x7fffffff)*8); e != nil {
			return 0, e
		}
		return int64(order.Uint64(b[:])), nil
	}
	return 0, os.ErrNotExist
}
func (s *store) fromPack(id objectID, kind string, depth int) ([]byte, error) {
	if s.packs == nil {
		s.packs = []string{}
		d, e := s.w.open(".git/objects/pack", true)
		if e != nil {
			return nil, e
		}
		files, _ := d.ReadDir(256)
		d.Close()
		for _, f := range files {
			if strings.HasSuffix(f.Name(), ".idx") && f.Type().IsRegular() && len(s.packs) < 32 {
				s.packs = append(s.packs, ".git/objects/pack/"+strings.TrimSuffix(f.Name(), ".idx"))
			}
		}
	}
	for _, p := range s.packs {
		file, e := s.w.open(p+".idx", false)
		if e != nil {
			continue
		}
		offset, e := packOffset(file, id)
		file.Close()
		if e != nil {
			continue
		}
		pack, e := s.w.open(p+".pack", false)
		if e != nil {
			return nil, e
		}
		defer pack.Close()
		return s.packed(pack, offset, kind, depth)
	}
	return nil, os.ErrNotExist
}

func (s *store) packed(f *os.File, offset int64, kind string, depth int) ([]byte, error) {
	if offset < 12 || depth > 32 || s.budget <= 0 {
		return nil, errUnsupported
	}
	var b [48]byte
	// A small final delta can end fewer than 48 bytes before the pack
	// trailer. Only the variable-length header has to fit in this read.
	n, readErr := f.ReadAt(b[:], offset)
	if (readErr != nil && readErr != io.EOF) || n <= sha1.Size {
		return nil, errUnsupported
	}
	t := b[0] >> 4 & 7
	size := int(b[0] & 15)
	i := 1
	for b[i-1]&128 != 0 {
		if i > 4 {
			return nil, errUnsupported
		}
		size |= int(b[i]&127) << (4 + 7*(i-1))
		i++
	}
	if size < 0 || size > maxObject {
		if kind == "blob" {
			return nil, errBlobLarge
		}
		return nil, errUnsupported
	}
	if err := checkBlobSize(uint64(size), s.blobLimit); err != nil {
		return nil, err
	}
	var parent int64
	var ref objectID
	switch t {
	case 1, 2, 3:
		if [...]string{"", "commit", "tree", "blob"}[t] != kind {
			return nil, errUnsupported
		}
	case 6:
		distance := int64(b[i] & 127)
		i++
		for b[i-1]&128 != 0 {
			if distance >= 1<<55 {
				return nil, errUnsupported
			}
			distance = (distance+1)<<7 | int64(b[i]&127)
			i++
		}
		if distance == 0 || distance >= offset {
			return nil, errUnsupported
		}
		parent = offset - distance
	case 7:
		copy(ref[:], b[i:i+20])
		i += 20
	default:
		return nil, errUnsupported
	}
	if i >= n-sha1.Size {
		return nil, errUnsupported
	}
	body, e := s.expand(io.NewSectionReader(f, offset+int64(i), maxObject+65536), false)
	if e != nil {
		return nil, e
	}
	if len(body) != size {
		return nil, errUnsupported
	}
	if t < 6 {
		return body, nil
	}
	var base []byte
	if t == 6 {
		base, e = s.packed(f, parent, kind, depth+1)
	} else {
		base, e = s.object(ref, kind, depth+1)
	}
	if e != nil {
		return nil, e
	}
	return s.applyDelta(base, body)
}

func (s *store) applyDelta(base, delta []byte) ([]byte, error) {
	source, k := binary.Uvarint(delta)
	if k <= 0 || source != uint64(len(base)) {
		return nil, errUnsupported
	}
	n, j := binary.Uvarint(delta[k:])
	if err := checkBlobSize(n, s.blobLimit); err != nil {
		return nil, err
	}
	if j <= 0 || n > maxObject || int(n) > s.budget {
		return nil, errUnsupported
	}
	delta = delta[k+j:]
	s.budget -= int(n)
	result := make([]byte, 0, int(n))
	for len(delta) > 0 {
		flag := delta[0]
		delta = delta[1:]
		if flag == 0 {
			return nil, errUnsupported
		}
		if flag < 128 {
			if int(flag) > len(delta) || len(result)+int(flag) > int(n) {
				return nil, errUnsupported
			}
			result = append(result, delta[:flag]...)
			delta = delta[flag:]
			continue
		}
		var fields [8]byte
		for bit := 0; bit < 7; bit++ {
			if flag&(1<<bit) != 0 {
				if len(delta) == 0 {
					return nil, errUnsupported
				}
				fields[bit] = delta[0]
				delta = delta[1:]
			}
		}
		start := int64(binary.LittleEndian.Uint32(fields[:]))
		length := int64(binary.LittleEndian.Uint32(fields[4:]))
		if length == 0 {
			length = 65536
		}
		if start+length > int64(len(base)) || int64(len(result))+length > int64(n) {
			return nil, errUnsupported
		}
		result = append(result, base[start:start+length]...)
	}
	if len(result) != int(n) {
		return nil, errUnsupported
	}
	return result, nil
}

func walkGitTree(data []byte, visit func(string, gitEntry) error) error {
	for len(data) > 0 {
		m, tail, ok := bytes.Cut(data, []byte{' '})
		if !ok {
			return errUnsupported
		}
		name, tail, ok := bytes.Cut(tail, []byte{0})
		if !ok || len(tail) < 20 || len(name) == 0 || len(name) > 255 || bytes.ContainsAny(name, "/") || !utf8.Valid(name) || string(name) == "." || string(name) == ".." {
			return errUnsupported
		}
		mode, e := strconv.ParseUint(string(m), 8, 32)
		if e != nil {
			return e
		}
		var oid objectID
		copy(oid[:], tail[:20])
		data = tail[20:]
		if err := visit(string(name), gitEntry{ID: oid, mode: uint32(mode)}); err != nil {
			return err
		}
	}
	return nil
}

func (s *store) readTree(id objectID, prefix string, depth int, result tree) error {
	if depth > 48 || len(prefix) > 4096 {
		return errUnsupported
	}
	data, e := s.object(id, "tree", 0)
	if e != nil {
		return e
	}
	return walkGitTree(data, func(name string, entry gitEntry) error {
		path := slashpath.Join(prefix, name)
		s.budget -= len(path) + 64
		if len(result) >= 50000 || s.budget < 0 {
			return errUnsupported
		}
		if entry.mode == 040000 {
			return s.readTree(entry.ID, path, depth+1, result)
		}
		result[path] = entry
		return nil
	})
}

func (w *workspace) readCommit(name string) (tree, error) {
	out := tree{}
	if name == "" {
		return out, nil
	}
	s := store{w: w, budget: 16 << 20}
	root, _, e := s.commitRoot(name)
	if e != nil {
		return nil, e
	}
	e = s.readTree(root, "", 0, out)
	if e != nil {
		return nil, e
	}
	return out, nil
}
