package main

import (
	"bufio"
	"cmp"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
)

const portLimit = 256

type listeningPort struct {
	Port    uint16 `json:"port"`
	Address string `json:"address"`
	Own     bool   `json:"own"`
}

// Each kernel table prints an address as 32-bit words in the host's byte order.
func procAddress(text string) (netip.Addr, bool) {
	raw, err := hex.DecodeString(text)
	if err != nil || len(raw) != 4 && len(raw) != 16 {
		return netip.Addr{}, false
	}
	for i := 0; i < len(raw); i += 4 {
		binary.NativeEndian.PutUint32(raw[i:], binary.BigEndian.Uint32(raw[i:]))
	}
	addr, ok := netip.AddrFromSlice(raw)
	return addr.Unmap(), ok
}

func readListeners(r io.Reader, uid string, found map[listeningPort]bool) {
	lines := bufio.NewScanner(r)
	for lines.Scan() {
		// sl, local address, remote address, state, queues, timer, retransmits, uid
		fields := strings.Fields(lines.Text())
		if len(fields) < 8 || fields[3] != "0A" {
			continue
		}
		address, port, _ := strings.Cut(fields[1], ":")
		n, err := strconv.ParseUint(port, 16, 16)
		addr, ok := procAddress(address)
		if err != nil || !ok || n == 0 {
			continue
		}
		found[listeningPort{uint16(n), addr.String(), fields[7] == uid}] = true
	}
}

// List TCP listeners without privileges and without connecting to a service.
// The kernel prints listeners before connections, so the byte limit does not
// hide one on a busy host.
func listeningPorts() (any, error) {
	found := map[listeningPort]bool{}
	tables := 0
	for _, name := range []string{"/proc/net/tcp", "/proc/net/tcp6"} {
		f, err := os.Open(name)
		if err != nil {
			continue
		}
		tables++
		readListeners(io.LimitReader(f, 1<<20), strconv.Itoa(os.Geteuid()), found)
		f.Close()
	}
	if tables == 0 {
		return nil, errors.New("Cannot list the listening ports on this host.")
	}
	ports := make([]listeningPort, 0, len(found))
	for item := range found {
		ports = append(ports, item)
	}
	slices.SortFunc(ports, func(a, b listeningPort) int {
		if a.Own != b.Own {
			if a.Own {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(a.Port, b.Port), strings.Compare(a.Address, b.Address))
	})
	partial := len(ports) > portLimit
	return M{"ports": ports[:min(len(ports), portLimit)], "partial": partial}, nil
}
