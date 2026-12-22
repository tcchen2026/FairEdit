package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const (
	settingsName  = "settings.json"
	settingsLimit = 16 << 10
)

// Hash the original path. The readable part is intentionally lossy and
// bounded. The file also binds its contents to the exact workspace path.
func workspaceKey(root string) string {
	var name strings.Builder
	separator := false
	for _, c := range root {
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		if !('a' <= c && c <= 'z' || '0' <= c && c <= '9') {
			separator = true
			continue
		}
		if separator && name.Len() > 0 {
			name.WriteByte('_')
		}
		separator = false
		name.WriteByte(byte(c))
	}
	prefix := name.String()
	if len(prefix) > 96 {
		prefix = strings.TrimLeft(prefix[len(prefix)-96:], "_")
	}
	if prefix == "" {
		prefix = "workspace"
	}
	sum := sha256.Sum256([]byte(root))
	return fmt.Sprintf("%s_%x", prefix, sum[:4])
}

// A caller chooses only a scope. The backend derives the directory from the
// authenticated account and pinned workspace, never from a request path.
func (w *workspace) settingsDirectory(key string, create bool) (*os.Root, error) {
	var base, name string
	var err error
	if w.remote {
		base, err = os.UserHomeDir()
		name = ".fairedit"
	} else {
		base, err = os.UserConfigDir()
		name = "fairedit"
	}
	if err != nil || !filepath.IsAbs(base) {
		return nil, errors.New("Settings directory unavailable.")
	}
	if create && !w.remote {
		if err := os.MkdirAll(base, 0700); err != nil {
			return nil, err
		}
	}
	root, err := os.OpenRoot(base)
	if err != nil {
		return nil, err
	}
	parts := []string{name}
	if key != "" {
		parts = append(parts, "workspaces", key)
	}
	for _, part := range parts {
		if create {
			if err := root.Mkdir(part, 0700); err != nil && !errors.Is(err, os.ErrExist) {
				root.Close()
				return nil, err
			}
		}
		parent := workspace{root: root}
		child, err := parent.directoryRoot(part)
		root.Close()
		if err != nil {
			return nil, err
		}
		root = child
	}
	return root, nil
}

func settingsValues(raw []byte, root string) (map[string]json.RawMessage, error) {
	var values map[string]json.RawMessage
	if len(raw) > settingsLimit || !utf8.Valid(raw) || json.Unmarshal(raw, &values) != nil || values == nil {
		return nil, errors.New("Settings must be a UTF-8 JSON object up to 16 KiB.")
	}
	if key, ok := values["_workspace"]; ok || root != "" {
		var stored string
		if root == "" || json.Unmarshal(key, &stored) != nil || stored != root {
			return nil, errors.New("Settings belong to a different workspace or lack a matching _workspace path.")
		}
		delete(values, "_workspace")
	}
	// Keep malformed user settings out of the general RPC decoder. The
	// desktop applies the per-key allowlist and checks individual ranges.
	if len(values) > 64 {
		return nil, errors.New("Too many settings.")
	}
	for _, value := range values {
		if len(value) > 256 || value[0] == '[' || value[0] == '{' {
			return nil, errors.New("Settings values must be short scalar values.")
		}
	}
	return values, nil
}

func (w *workspace) settings(a Args, save bool) (M, error) {
	var key, root string
	switch {
	case a.Kind == "remote" && w.remote:
	case a.Kind == "workspace" && w.only == "" && filepath.IsAbs(w.base) && utf8.ValidString(w.base):
		root = w.base
		key = workspaceKey(root)
	default:
		return nil, errors.New("Settings scope unavailable.")
	}

	var next []byte
	if save {
		values, err := settingsValues([]byte(a.Text), "")
		if err != nil {
			return nil, err
		}
		if root != "" {
			values["_workspace"], _ = json.Marshal(root)
		}
		next, err = json.MarshalIndent(values, "", "  ")
		if err != nil || len(next)+1 > settingsLimit {
			return nil, errors.New("Settings are too large.")
		}
		next = append(next, '\n')
		w.saves.Lock()
		defer w.saves.Unlock()
		if w.disconnected() {
			return nil, errors.New("Workspace disconnected.")
		}
	}

	reply := M{"key": key, "version": "new", "values": M{}}
	dir, err := w.settingsDirectory(key, save)
	if !save && errors.Is(err, os.ErrNotExist) {
		return reply, nil
	}
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	config := workspace{root: dir, only: settingsName}
	file, err := config.open(settingsName, false)
	var raw []byte
	var info os.FileInfo
	if err == nil {
		defer file.Close()
		info, err = file.Stat()
		if err != nil || info.Size() > settingsLimit {
			return nil, errors.New("Settings file exceeds 16 KiB or is unavailable.")
		}
		raw, err = readRange(file, 0, info.Size())
		if err != nil || checkVersion(file, info) != nil {
			return nil, errChanged
		}
		reply["values"], err = settingsValues(raw, root)
		if err != nil {
			return nil, err
		}
		reply["version"] = fmt.Sprintf("%x", sha256.Sum256(raw))
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if !save {
		return reply, nil
	}
	if reply["version"] != a.Version {
		return nil, errors.New("Settings changed on disk. Reopen Settings before saving.")
	}
	if file == nil {
		err = createSettings(dir, next)
	} else {
		attrs, check := checkReplacement(file, info)
		if check != nil {
			return nil, check
		}
		_, err = config.replaceFile(settingsName, file, info, attrs, raw, next)
	}
	if err != nil {
		return nil, err
	}
	reply["values"], _ = settingsValues(next, root)
	reply["version"] = fmt.Sprintf("%x", sha256.Sum256(next))
	return reply, nil
}

func createSettings(dir *os.Root, data []byte) error {
	tmp := ".fairedit-settings-" + rand.Text()
	f, err := dir.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer dir.Remove(tmp)
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	closed := f.Close()
	if err != nil {
		return err
	}
	if closed != nil {
		return closed
	}
	parent, err := dir.Open(".")
	if err != nil {
		return err
	}
	defer parent.Close()
	return renameExclusive(parent, tmp, parent, settingsName)
}
