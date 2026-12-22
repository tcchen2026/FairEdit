package main

import (
	"fmt"
	"strings"
	"testing"
)

func TestHistoryComparison(t *testing.T) {
	r := repo(t)
	var h gitHistory
	read := func() M {
		t.Helper()
		m, err := h.page(r.w, "")
		if err != nil || m["partial"] != false {
			t.Fatalf("history: %v %v", m, err)
		}
		return m
	}
	if page := read(); page["states"] != "" || page["cursor"] != "" {
		t.Fatal(page)
	}
	r.git("commit", "--allow-empty", "-qm", "First")
	if page := read(); page["upstream"] != "" || page["states"] != "?" {
		t.Fatal(page)
	}
	first := h.listed[0]
	r.git("update-ref", "refs/remotes/origin/main", "HEAD")
	r.git("commit", "--allow-empty", "-qm", "Second")
	if page := read(); page["states"] != "UP" || page["upstream"] != "origin/main" || first != h.listed[1] {
		t.Fatal(page)
	}

	// The tracking branch includes a different parent of the merge.
	r.git("checkout", "-qb", "topic", "HEAD~")
	r.git("commit", "--allow-empty", "-qm", "Topic")
	r.git("update-ref", "refs/remotes/other/release", "HEAD")
	r.git("checkout", "-q", "main")
	r.git("merge", "-q", "--no-ff", "-m", "Merge", "topic")
	r.git("config", "branch.main.remote", "other")
	r.git("config", "branch.main.merge", "refs/heads/release")
	r.git("gc", "-q")
	h = gitHistory{}
	page := read()
	if page["upstream"] != "other/release" || len(h.listed) != 4 {
		t.Fatal(page)
	}
	want := map[string]byte{"Merge": 'U', "Second": 'U', "Topic": 'P', "First": 'P'}
	for i, c := range h.listed {
		if want[c.Message] != page["states"].(string)[i] || c.Author != "Tester" || c.Time <= 0 {
			t.Errorf("unexpected commit %v in %v", c, page)
		}
	}
}

func TestHistoryPaging(t *testing.T) {
	r := repo(t)
	var input strings.Builder
	for i := 1; i <= 1005; i++ {
		fmt.Fprintf(&input, "commit refs/heads/main\ncommitter Tester <t@example.invalid> %d +0000\ndata 4\n%04d\n\n", 1700000000+i, i)
	}
	cmd := r.command("fast-import", "--quiet")
	cmd.Stdin = strings.NewReader(input.String())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	r.git("update-ref", "refs/remotes/origin/main", "HEAD~3")
	var h gitHistory
	cursor := ""
	for count := 0; count < historyLimit; {
		page, err := h.page(r.w, cursor)
		if err != nil || page["partial"] != false {
			t.Fatalf("page: %v %v", page, err)
		}
		items := page["items"].([]*historyCommit)
		if len(items) < 1 || len(items) > historyPageSize || items[0].Message != fmt.Sprintf("%04d", 1005-count) {
			t.Fatal("invalid history page", count, items)
		}
		count += len(items)
		cursor = page["cursor"].(string)
		if (cursor == "") != (count == historyLimit) || len(h.nodes) > count+1 {
			t.Fatal("unexpected read-ahead or cursor", count, len(h.nodes), cursor)
		}
		if count >= 4 && page["states"] != "UUU"+strings.Repeat("P", count-3) {
			t.Fatal(page["states"])
		}
	}
	page, _ := h.page(r.w, "")
	r.git("update-ref", "refs/remotes/origin/main", "HEAD")
	if _, err := h.page(r.w, page["cursor"].(string)); err == nil {
		t.Fatal("continued a stale page across a push")
	}
}
