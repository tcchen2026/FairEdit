package main

import (
	"encoding/binary"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"testing"
)

func procRow(address string, port int, state string, uid int) string {
	raw := netip.MustParseAddr(address).AsSlice()
	text := ""
	for i := 0; i < len(raw); i += 4 {
		text += fmt.Sprintf("%08X", binary.NativeEndian.Uint32(raw[i:]))
	}
	return fmt.Sprintf("   0: %s:%04X 00000000:0000 %s 00000000:00000000 00:00000000 00000000 %5d        0 1 1\n", text, port, state, uid)
}

func TestListenersComeFromKernelTables(t *testing.T) {
	table := "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
		procRow("127.0.0.1", 3000, "0A", 1000) +
		procRow("127.0.0.1", 3000, "0A", 1000) +
		procRow("0.0.0.0", 22, "0A", 0) +
		procRow("::1", 5173, "0A", 1000) +
		procRow("::ffff:127.0.0.1", 8080, "0A", 1000) +
		procRow("127.0.0.1", 4000, "01", 1000) +
		"   9: broken:0BB8 0:0 0A 0 0 0 1000\n   9: 0100007F:0000 0:0 0A 0 0 0 1000 0\n\n"
	found := map[listeningPort]bool{}
	readListeners(strings.NewReader(table), "1000", found)
	for _, item := range []listeningPort{
		{3000, "127.0.0.1", true}, {22, "0.0.0.0", false}, {5173, "::1", true}, {8080, "127.0.0.1", true},
	} {
		if !found[item] {
			t.Errorf("missing %v in %v", item, found)
		}
	}
	if len(found) != 4 {
		t.Errorf("unexpected listeners %v", found)
	}
}

func TestFolderGrantListsItsOwnListeners(t *testing.T) {
	want := map[string]int{}
	for _, address := range []string{"127.0.0.1", "::1"} {
		l, err := net.Listen("tcp", net.JoinHostPort(address, "0"))
		if err != nil {
			t.Logf("skip %s: %v", address, err)
			continue
		}
		defer l.Close()
		want[address] = l.Addr().(*net.TCPAddr).Port
	}
	dir := t.TempDir()
	w, err := openWorkspace(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer w.close()
	reply, err := w.dispatch("ports", Args{})
	if err != nil {
		t.Fatal(err)
	}
	ports := reply.(M)["ports"].([]listeningPort)
	for address, port := range want {
		seen := false
		for _, item := range ports {
			seen = seen || item == listeningPort{uint16(port), address, true}
		}
		if !seen {
			t.Errorf("missing %s:%d as uid %s in %v", address, port, strconv.Itoa(os.Geteuid()), ports)
		}
	}
	if err := os.WriteFile(dir+"/file", nil, 0600); err != nil {
		t.Fatal(err)
	}
	single, err := openWorkspace(dir + "/file")
	if err != nil {
		t.Fatal(err)
	}
	defer single.close()
	if _, err := single.dispatch("ports", Args{}); err == nil {
		t.Error("a single-file grant listed the host's ports")
	}
}
