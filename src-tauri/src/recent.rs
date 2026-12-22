//! Only the desktop chooses the history file and the host for an entry.
//! A remote window can read and forget entries for its own SSH alias only.
use crate::protocol;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};

const LIMIT: usize = 16;
const MAX_BYTES: u64 = 1 << 20;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Recent {
    pub host: Option<String>,
    pub root: String,
    pub file: Option<String>,
    pub single: bool,
}

impl Recent {
    pub fn workspace(info: &Value, host: Option<&str>) -> Self {
        let only = info["only"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from);
        Self {
            host: host.map(String::from),
            root: info["root"].as_str().unwrap_or_default().to_owned(),
            single: only.is_some(),
            file: only,
        }
    }

    fn valid(&self) -> bool {
        let absolute = match &self.host {
            None => std::path::Path::new(&self.root).is_absolute(),
            Some(host) => {
                self.root.starts_with('/')
                    && crate::ssh::Target::new(host.clone(), self.root.clone(), false).is_ok()
            }
        };
        absolute
            && self.root.len() <= 4096
            && !self.root.chars().any(char::is_control)
            && (!self.single || self.file.as_ref().is_some_and(|f| !f.contains('/')))
            && self.file.as_ref().is_none_or(|f| {
                protocol::relative(f)
                    && !f.chars().any(char::is_control)
                    && (self.host.is_some() || !cfg!(windows) || !f.contains(['\\', ':']))
            })
    }

    pub fn local_path(&self) -> PathBuf {
        let mut path = PathBuf::from(&self.root);
        if self.single {
            if let Some(file) = &self.file {
                path.push(file);
            }
        }
        path
    }

    pub fn verify_local(&self, info: &Value) -> Result<(), String> {
        let actual = Self::workspace(info, None);
        if self.host.is_some()
            || self.single != actual.single
            || self.local_path() != actual.local_path()
        {
            return Err("The recent path changed. Select the file or folder again.".into());
        }
        Ok(())
    }

    fn normalized_root(&self) -> String {
        if cfg!(windows) && self.host.is_none() {
            self.root.replace('\\', "/")
        } else {
            self.root.clone()
        }
    }

    fn full_path(&self) -> String {
        let root = self.normalized_root();
        match &self.file {
            Some(file) => format!("{}/{}", root.trim_end_matches('/'), file),
            None => root,
        }
    }

    fn visible(&self, host: Option<&str>) -> bool {
        host.is_none() || self.host.as_deref() == host
    }

    pub fn with_file(&self, path: &str) -> Self {
        Self {
            file: Some(path.to_owned()),
            ..self.clone()
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub struct Recents {
    entries: Vec<Recent>,
    machines: Vec<String>,
}

impl Recents {
    fn connected(&mut self, host: &str) {
        self.machines.retain(|name| name != host);
        self.machines.insert(0, host.to_owned());
        self.machines.truncate(LIMIT);
    }
}

#[derive(Clone)]
pub struct History {
    directory: PathBuf,
    gate: Arc<Mutex<()>>,
    #[cfg(target_os = "macos")]
    dock: Arc<Mutex<Vec<Recent>>>,
}

impl History {
    pub fn new(directory: PathBuf) -> Self {
        let history = Self {
            directory,
            gate: Default::default(),
            #[cfg(target_os = "macos")]
            dock: Default::default(),
        };
        #[cfg(target_os = "macos")]
        history.update_dock(history.load().entries);
        history
    }

    // AppKit asks for a synchronous menu. Never open a file or wait for a
    // history writer on the main thread while the Dock is tracking a click.
    #[cfg(target_os = "macos")]
    fn update_dock(&self, entries: Vec<Recent>) {
        let folders = entries
            .into_iter()
            .filter(|r| r.file.is_none())
            .take(10)
            .collect();
        *self.dock.lock().unwrap() = folders;
    }

    #[cfg(target_os = "macos")]
    pub fn dock_folders(&self) -> Vec<Recent> {
        self.dock.lock().unwrap().clone()
    }

    fn load(&self) -> Recents {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Stored {
            Current(Recents),
            Paths(Vec<Recent>),
        }
        let Ok(file) = File::open(self.directory.join("recent.json")) else {
            return Recents::default();
        };
        let (mut data, legacy) = match serde_json::from_reader(file.take(MAX_BYTES)) {
            Ok(Stored::Current(data)) => (data, false),
            Ok(Stored::Paths(entries)) => (
                Recents {
                    entries,
                    machines: vec![],
                },
                true,
            ),
            Err(_) => return Recents::default(),
        };
        data.entries.retain(Recent::valid);
        data.entries.truncate(4 * LIMIT);
        if legacy {
            data.machines = data.entries.iter().filter_map(|r| r.host.clone()).collect();
        }
        let mut seen = std::collections::HashSet::new();
        data.machines.retain(|host| {
            crate::ssh::Target::new(host.clone(), String::new(), false).is_ok()
                && seen.insert(host.clone())
        });
        data.machines.truncate(LIMIT);
        data
    }

    pub fn visible(&self, host: Option<&str>) -> Recents {
        let mut data = self.load();
        if host.is_some() {
            data.entries.retain(|r| r.visible(host));
            data.machines.clear();
        }
        data
    }

    pub fn list(&self, host: Option<&str>) -> Vec<Recent> {
        self.visible(host).entries
    }

    fn edit(&self, update: impl FnOnce(&mut Recents)) -> io::Result<()> {
        let _guard = self.gate.lock().unwrap();
        fs::create_dir_all(&self.directory)?;
        let mut options = OpenOptions::new();
        options.create(true).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = options.open(self.directory.join("recent.lock"))?;
        // Other windows may be publishing at the same time. Bound contention
        // so a stuck process can never prevent opening a workspace.
        for attempt in 0..=5 {
            match lock.try_lock() {
                Ok(()) => break,
                Err(fs::TryLockError::WouldBlock) if attempt < 5 => {
                    std::thread::sleep(std::time::Duration::from_millis(1 << attempt));
                }
                Err(e) => return Err(e.into()),
            }
        }
        let mut data = self.load();
        update(&mut data);
        let encoded = serde_json::to_vec(&data)?;
        if encoded.len() as u64 > MAX_BYTES {
            return Err(io::Error::other("History is too large."));
        }
        let mut tmp = tempfile::NamedTempFile::new_in(&self.directory)?;
        tmp.write_all(&encoded)?;
        tmp.persist(self.directory.join("recent.json"))
            .map_err(|e| e.error)?;
        #[cfg(target_os = "macos")]
        self.update_dock(data.entries);
        // Explicit unlock also covers a concurrent fork before exec.
        lock.unlock()
    }

    pub fn connected(&self, host: &str) -> io::Result<()> {
        self.edit(|data| data.connected(host))
    }

    pub fn record(&self, item: Recent) -> io::Result<()> {
        if !item.valid() {
            return Ok(());
        }
        // Missing or read-only history must never prevent a workspace from opening.
        self.edit(|data| {
            if let Some(host) = &item.host {
                data.connected(host);
            }
            let entries = &mut data.entries;
            let path = item.full_path();
            let mut count = 0;
            entries.retain(|r| {
                if r.host.is_some() != item.host.is_some()
                    || r.file.is_some() != item.file.is_some()
                {
                    return true;
                }
                if r.host == item.host && r.full_path() == path {
                    return false;
                }
                count += 1;
                count < LIMIT
            });
            entries.insert(0, item);
        })
    }

    pub fn changed(&self, workspace: &Recent, from: &str, to: Option<&str>) {
        let source = workspace.with_file(from).full_path();
        let dest = to.map(|path| workspace.with_file(path).full_path());
        let suffix = |path: &str| {
            path == source
                || path
                    .strip_prefix(&source)
                    .is_some_and(|tail| tail.starts_with('/'))
        };
        let _ = self.edit(|data| {
            let entries = &mut data.entries;
            let mut seen = std::collections::HashSet::new();
            entries.retain_mut(|item| {
                if item.host != workspace.host {
                    return true;
                }
                let path = item.full_path();
                if suffix(&path) {
                    let Some(target) = &dest else { return false };
                    let root = item.normalized_root();
                    let native = |s: String| {
                        if cfg!(windows) && workspace.host.is_none() {
                            s.replace('/', "\\")
                        } else {
                            s
                        }
                    };
                    if suffix(&root) {
                        item.root = native(format!("{}{}", target, &root[source.len()..]));
                    } else {
                        let full = format!("{}{}", target, &path[source.len()..]);
                        let Some((parent, file)) = full.rsplit_once('/') else {
                            return false;
                        };
                        if item.single {
                            let parent = if parent.is_empty() {
                                "/".into()
                            } else if parent.ends_with(':') {
                                format!("{parent}/")
                            } else {
                                parent.to_owned()
                            };
                            item.root = native(parent);
                            item.file = Some(file.to_owned());
                        } else {
                            item.root = workspace.root.clone();
                            let prefix = workspace.normalized_root();
                            item.file = full
                                .strip_prefix(prefix.trim_end_matches('/'))
                                .and_then(|p| p.strip_prefix('/'))
                                .map(String::from);
                            if item.file.is_none() {
                                return false;
                            }
                        }
                    }
                }
                item.valid() && seen.insert((item.file.is_some(), item.full_path()))
            });
        });
    }

    pub fn forget(&self, host: Option<&str>, item: Option<&Recent>) -> io::Result<()> {
        self.edit(|data| {
            data.entries
                .retain(|r| !r.visible(host) || item.is_some_and(|i| i != r));
            if item.is_none() {
                data.machines.retain(|name| host.is_some_and(|h| name != h));
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_history_is_local_bounded_and_independent_of_folder_grants() {
        let dir = tempfile::tempdir().unwrap();
        let history = History::new(dir.path().into());
        let old = r#"[{"root":"/path","host":"alias","single":false,"file":null}]"#;
        fs::write(dir.path().join("recent.json"), old).unwrap();
        assert_eq!(history.visible(None).machines, ["alias"]);
        history.connected("user@host").unwrap();
        history.connected("host").unwrap();
        history.connected("user@host").unwrap();
        assert_eq!(
            history.visible(None).machines,
            ["user@host", "host", "alias"]
        );
        let scoped = history.visible(Some("host"));
        assert!(scoped.entries.is_empty() && scoped.machines.is_empty());
        history.forget(Some("host"), None).unwrap();
        assert_eq!(history.visible(None).machines, ["user@host", "alias"]);
        for i in 0..LIMIT + 2 {
            history.connected(&format!("host-{i}")).unwrap();
        }
        assert_eq!(history.visible(None).machines.len(), LIMIT);
        history.forget(None, None).unwrap();
        assert!(history.visible(None).machines.is_empty());
    }

    #[test]
    fn recent_paths_cannot_change_the_grant() {
        let info = serde_json::json!({"root":"/project", "only":"one"});
        let one = Recent::workspace(&info, None);
        assert!(one.verify_local(&info).is_ok());
        let directory = serde_json::json!({"root":"/project/one","only":""});
        assert!(one.verify_local(&directory).is_err());
        assert!(Recent::workspace(&directory, None)
            .verify_local(&info)
            .is_err());
        let folder = Recent::workspace(&directory, None).with_file("sub/doc");
        assert!(folder.verify_local(&directory).is_ok());
        assert!(folder
            .verify_local(&serde_json::json!({"root":"/other", "only":""}))
            .is_err());
    }

    #[test]
    fn independent_windows_publish_complete_records() {
        let dir = tempfile::tempdir().unwrap();
        let folder = Recent {
            host: None,
            root: dir.path().to_string_lossy().into_owned(),
            file: None,
            single: false,
        };
        std::thread::scope(|scope| {
            for n in 0..2 {
                let history = History::new(dir.path().to_owned());
                let folder = folder.clone();
                scope.spawn(move || {
                    for i in 0..8 {
                        history
                            .record(folder.with_file(&format!("{n}-{i}")))
                            .unwrap();
                    }
                });
            }
        });
        let history = History::new(dir.path().to_owned());
        assert_eq!(history.list(None).len(), LIMIT);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let stat = fs::metadata(dir.path().join("recent.json")).unwrap();
            assert_eq!(stat.permissions().mode() & 0o077, 0);
        }
    }

    #[test]
    fn per_host_history_is_bounded_and_never_confuses_file_grants() {
        let dir = tempfile::tempdir().unwrap();
        let history = History::new(dir.path().to_path_buf());
        let local = Recent {
            host: None,
            root: std::env::temp_dir().to_string_lossy().into_owned(),
            file: None,
            single: false,
        };
        let remote = Recent {
            host: Some("rpi".into()),
            root: "/home/test".into(),
            ..local.clone()
        };
        let other = Recent {
            host: Some("other".into()),
            ..remote.clone()
        };
        history.record(local.clone()).unwrap();
        history.record(other.clone()).unwrap();
        history.record(remote.clone()).unwrap();
        history.record(remote.with_file("../../a")).unwrap();
        for i in 0..40 {
            history
                .record(remote.with_file(&format!("sub/{i}")))
                .unwrap();
        }
        history.record(remote.with_file("sub/32")).unwrap();
        assert_eq!(history.list(Some("rpi")).len(), LIMIT + 1);
        assert_eq!(history.list(Some("rpi"))[0].file.as_deref(), Some("sub/32"));
        let single = Recent {
            root: "/home/test/sub".into(),
            file: Some("32".into()),
            single: true,
            ..remote.clone()
        };
        history.record(single.clone()).unwrap();
        assert_eq!(history.list(Some("rpi")).len(), LIMIT + 1);
        assert_eq!(history.list(Some("rpi"))[0], single);
        history.changed(&remote, "sub", Some("renamed"));
        assert_eq!(history.list(Some("rpi"))[0].root, "/home/test/renamed");
        history.changed(&remote, "renamed/32", Some("first"));
        let item = &history.list(Some("rpi"))[0];
        assert_eq!(item.root, "/home/test");
        assert_eq!(item.file.as_deref(), Some("first"));
        history.changed(&remote, "renamed", None);
        assert_eq!(history.list(Some("rpi")).len(), 2);
        history.forget(Some("rpi"), Some(&other)).unwrap();
        history.forget(Some("rpi"), None).unwrap();
        assert_eq!(history.list(None), vec![other, local]);
        history.forget(None, None).unwrap();
        assert!(history.list(None).is_empty());
    }
}
