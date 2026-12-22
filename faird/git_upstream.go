package main

import "strings"

type gitTip struct {
	ref, oid, tracking, upstream string
}

func (t gitTip) key() string {
	return t.oid + ":" + t.upstream + ":" + t.tracking
}

// Read just the current branch's conventional tracking settings. Never
// follow includes, run helpers, or enumerate other remote branches.
func trackingRef(config, branch string) string {
	var remote, merge string
	active := false
	for line := range strings.SplitSeq(config, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			kind, name, _ := strings.Cut(line[1:], `"`)
			active = strings.EqualFold(strings.TrimSpace(kind), "branch") && name == branch+`"]`
			continue
		}
		if !active {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		value = strings.Trim(strings.TrimSpace(value), `"`)
		switch strings.ToLower(strings.TrimSpace(key)) {
		case "remote":
			remote = value
		case "merge":
			if merge != "" {
				return ""
			}
			merge = value
		}
	}
	if remote == "" && merge == "" {
		remote, merge = "origin", "refs/heads/"+branch
	}
	if remote == "" || remote == "." || !strings.HasPrefix(merge, "refs/heads/") {
		return ""
	}
	ref := "refs/remotes/" + remote + "/" + strings.TrimPrefix(merge, "refs/heads/")
	if len(ref) > 512 || strings.ContainsAny(ref, " \t\\:*?\"") {
		return ""
	}
	return ref
}

func (w *workspace) historyTip() (gitTip, error) {
	name, oid, ref, err := w.head()
	t := gitTip{ref: ref, oid: strings.ToLower(oid)}
	if err != nil || ref == "" {
		return t, err
	}
	if config, err := w.smallFile(".git/config", 128<<10); err == nil {
		tracking := trackingRef(string(config), name)
		if tracking != "" && w.allowed(tracking) {
			t.tracking = tracking
			if id, err := w.readRef(tracking); err == nil {
				t.upstream = strings.ToLower(id)
			}
		}
	}
	return t, nil
}
