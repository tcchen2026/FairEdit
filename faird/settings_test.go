package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWorkspaceKey(t *testing.T) {
	for path, want := range map[string]string{
		"/work/a-b":      "work_a_b_812eaaeb",
		"/work/a_b":      "work_a_b_a183c0b3",
		"/work/a/b":      "work_a_b_ddaf7079",
		"/work/FairEdit": "work_fairedit_2bb5f8a0",
		"/":              "workspace_8a5edab2",
	} {
		if key := workspaceKey(path); key != want {
			t.Errorf("key for %q = %q, want %q", path, key, want)
		}
	}
	root := "/" + strings.Repeat("a", 320) + "/Sub.folder + Example"
	key := workspaceKey(root)
	if len(key) > 105 || !strings.Contains(key, "sub_folder_example_") || key == workspaceKey(strings.ToLower(root)) {
		t.Fatal("invalid shortened key", key)
	}
}

func settingsHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("APPDATA", filepath.Join(home, "AppData"))
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	return home
}

func TestWorkspaceSettingsScopes(t *testing.T) {
	home := settingsHome(t)
	dir := t.TempDir()
	w := fixture(t, dir)
	userConfig, err := os.UserConfigDir()
	if err != nil || !strings.HasPrefix(userConfig, home) {
		t.Fatal("unexpected test config directory")
	}
	const tab = "{\"editor.tabSize\":2}"
	for _, remote := range []bool{false, true} {
		w.remote = remote
		base := filepath.Join(userConfig, "fairedit")
		if remote {
			base = filepath.Join(home, ".fairedit")
		}
		info, err := w.settings(Args{Kind: "workspace"}, false)
		if err != nil || info["version"] != "new" || info["key"] != workspaceKey(w.base) {
			t.Fatal(info, err)
		}
		if _, err := os.Stat(base); !os.IsNotExist(err) {
			t.Fatal("reading created settings", err)
		}
		args := Args{Kind: "workspace", Text: tab, Version: "new", Path: "unrelated"}
		saved, err := w.settings(args, true)
		if err != nil || saved["version"] == "new" {
			t.Fatal(saved, err)
		}
		read, err := w.settings(Args{Kind: "workspace"}, false)
		if err != nil || saved["version"] != read["version"] {
			t.Fatal(read, err)
		}
		if _, err = w.settings(args, true); err == nil {
			t.Fatal("stale create succeeded")
		}
		args.Version = saved["version"].(string)
		args.Text = "{}"
		if _, err = w.settings(args, true); err != nil {
			t.Fatal(err)
		}
		if _, err = w.settings(args, true); err == nil {
			t.Fatal("stale write succeeded")
		}
		path := filepath.Join(base, "workspaces", workspaceKey(w.base), settingsName)
		data, err := os.ReadFile(path)
		var disk M
		if err != nil || json.Unmarshal(data, &disk) != nil || disk["_workspace"] != w.base || len(disk) != 1 {
			t.Fatal(disk, err)
		}
		other := []byte("{\"_workspace\":\"/different\"}")
		put(t, path, other)
		if _, err = w.settings(args, false); err == nil {
			t.Fatal("loaded another workspace's settings")
		}
		if _, err = w.settings(args, true); err == nil {
			t.Fatal("replaced another workspace's settings")
		}
		if data, _ := os.ReadFile(path); string(data) != string(other) {
			t.Fatal("original settings changed")
		}

		args = Args{Kind: "remote", Text: tab, Version: "new"}
		if _, err = w.settings(args, true); (err == nil) != remote {
			t.Fatal("remote scope", remote, err)
		}
		if remote {
			data, err = os.ReadFile(filepath.Join(base, settingsName))
			if err != nil || strings.Contains(string(data), "_workspace") {
				t.Fatal(string(data), err)
			}
		}
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatal("configuration leaked into project", files)
	}
	put(t, filepath.Join(dir, "only.txt"), nil)
	one := fixture(t, filepath.Join(dir, "only.txt"))
	one.remote = true
	for _, kind := range []string{"user", "workspace", "../other"} {
		if _, err := one.settings(Args{Kind: kind}, false); err == nil {
			t.Fatal("invalid single-file scope", kind)
		}
	}
}

func TestSettingsLinksAndInvalidData(t *testing.T) {
	home := settingsHome(t)
	w := fixture(t, t.TempDir())
	w.remote = true
	settings := Args{Kind: "remote", Version: "new", Text: "{}"}
	for _, data := range []string{"", "null", "[]", "{\"_workspace\":\"/wrong\"}", strings.Repeat(" ", settingsLimit) + "{}"} {
		a := settings
		a.Text = data
		if _, err := w.settings(a, true); err == nil {
			t.Fatal("invalid settings saved")
		}
	}
	if err := os.Mkdir(filepath.Join(home, ".fairedit"), 0700); err != nil {
		t.Fatal(err)
	}
	other := t.TempDir()
	put(t, filepath.Join(other, settingsName), []byte("{}"))
	makeLink(t, home, ".fairedit/workspaces", other)
	makeLink(t, home, ".fairedit/settings.json", filepath.Join(other, settingsName))
	for _, kind := range []string{"remote", "workspace"} {
		settings.Kind = kind
		for _, save := range []bool{false, true} {
			if _, err := w.settings(settings, save); err == nil {
				t.Fatal("followed settings link", kind, save)
			}
		}
	}
	if files, _ := os.ReadDir(other); len(files) != 1 {
		t.Fatal("created linked workspace directory")
	}
}

func TestSearchSizeOverride(t *testing.T) {
	dir := t.TempDir()
	w := fixture(t, dir)
	put(t, filepath.Join(dir, "one.txt"), []byte("needle"))
	put(t, filepath.Join(dir, "two.txt"), []byte("needle+"))
	put(t, filepath.Join(dir, "large.txt"), []byte("needle"))
	if err := os.Truncate(filepath.Join(dir, "large.txt"), maxSearchFile+1); err != nil {
		t.Fatal(err)
	}
	for _, a := range []Args{
		{Query: "needle", MaxFileSize: 6},
		{Query: "needle", Regex: true, MaxFileSize: 6},
		{Query: "6e 65", Hex: true, MaxFileSize: 6},
	} {
		if hits := searchHits(t, w, a); len(hits) != 1 || hits[0]["path"] != "one.txt" {
			t.Fatal(hits)
		}
	}
	if hits := searchHits(t, w, Args{Query: "needle", MaxFileSize: 1 << 40}); len(hits) != 2 {
		t.Fatal("exceeded hard search cap", hits)
	}
}
