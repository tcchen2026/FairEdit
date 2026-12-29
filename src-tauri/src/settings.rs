//! Only the local desktop can write User settings. A remote connection may
//! supply bounded display preferences for its own window, never local paths.
use crate::backend::{Backend, Reply};
#[cfg(not(target_os = "ios"))]
use crate::Caller;
use serde::Deserialize;
use serde_json::{json, Value};
#[cfg(not(target_os = "ios"))]
use sha2::{Digest, Sha256};
use std::path::PathBuf;
#[cfg(not(target_os = "ios"))]
use std::{
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Write},
};
#[cfg(not(target_os = "ios"))]
use tauri::State;

#[cfg(not(target_os = "ios"))]
const MAX_BYTES: u64 = 16 << 10;
const CHANGED: &str = "Settings changed on disk. Reopen Settings before saving.";
const BAD_FILE: &str =
    "Choose a regular settings file containing a UTF-8 JSON object up to 16 KiB.";
#[cfg(not(target_os = "ios"))]
const WRITE_FAILED: &str = "Could not save User settings.";

pub struct Settings(pub PathBuf);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    version: String,
    values: Value,
}

// No shell, command, executable, path, link policy or local grant is
// configurable by a workspace. Unknown keys also prevent destructive edits.
fn check(values: &Value) -> Result<(), String> {
    for (key, value) in values.as_object().ok_or(BAD_FILE)? {
        let number = |min: u64, max| value.as_u64().is_some_and(|n| (min..=max).contains(&n));
        let ok = match key.as_str() {
            "workbench.colorTheme" => matches!(value.as_str(), Some("Graphite" | "Black" | "Mist")),
            "editor.tabSize" => number(1, 16),
            "editor.fontSize" | "terminal.integrated.fontSize" => number(10, 30),
            "editor.wordWrap" => matches!(value.as_str(), Some("on" | "off")),
            "search.maxFileSize" => number(1, 32 << 20),
            _ => {
                return Err("Unsupported settings key. Review the JSON file before editing.".into())
            }
        };
        if !ok {
            return Err(format!("Invalid value for {key}."));
        }
    }
    Ok(())
}

#[cfg(not(target_os = "ios"))]
fn revision(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn valid_version(s: &str) -> bool {
    s == "new" || (s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
}

fn valid_key(s: &str) -> bool {
    let Some((name, suffix)) = s.rsplit_once('_') else {
        return false;
    };
    (1..=96).contains(&name.len())
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
        && suffix.len() == 8
        && suffix.bytes().all(|c| c.is_ascii_hexdigit())
}

impl Settings {
    #[cfg(not(target_os = "ios"))]
    fn read(&self) -> Result<(Value, String), String> {
        let file = self.0.join("settings.json");
        for path in [&self.0, &file] {
            match fs::symlink_metadata(path) {
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok((json!({}), "new".into())),
                Ok(m) if *path == self.0 && m.is_dir() => (),
                Ok(m) if *path == file && m.is_file() && m.len() <= MAX_BYTES => (),
                _ => return Err(BAD_FILE.into()),
            }
        }
        let mut bytes = vec![];
        File::open(&file)
            .map_err(|_| BAD_FILE)?
            .take(MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| BAD_FILE)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(BAD_FILE.into());
        }
        let values = serde_json::from_slice(&bytes).map_err(|_| BAD_FILE)?;
        check(&values)?;
        Ok((values, revision(&bytes)))
    }

    #[cfg(not(target_os = "ios"))]
    fn user(&self, remote: bool, change: Option<Change>) -> Reply {
        let file = self.0.join("settings.json");
        let (values, version) = if let Some(change) = change {
            if remote {
                return Err("Change User settings from a local window.".into());
            }
            check(&change.values)?;
            fs::create_dir_all(&self.0).map_err(|_| WRITE_FAILED)?;
            if !fs::symlink_metadata(&self.0).is_ok_and(|m| m.is_dir()) {
                return Err(WRITE_FAILED.into());
            }
            let mut options = OpenOptions::new();
            options.read(true).write(true);
            let lock_path = self.0.join("settings.lock");
            match fs::symlink_metadata(&lock_path) {
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    options.create_new(true);
                }
                Ok(m) if m.is_file() => (),
                _ => return Err(WRITE_FAILED.into()),
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let lock = options.open(lock_path).map_err(|_| WRITE_FAILED)?;
            lock.try_lock()
                .map_err(|_| "Another window is saving User settings.")?;
            let (_, version) = self.read()?;
            if version != change.version {
                return Err(CHANGED.into());
            }
            let mut data = serde_json::to_vec_pretty(&change.values).map_err(|_| WRITE_FAILED)?;
            data.push(b'\n');
            let mut tmp = tempfile::NamedTempFile::new_in(&self.0).map_err(|_| WRITE_FAILED)?;
            tmp.write_all(&data).map_err(|_| WRITE_FAILED)?;
            tmp.as_file().sync_all().map_err(|_| WRITE_FAILED)?;
            if version == "new" {
                tmp.persist_noclobber(&file).map_err(|_| WRITE_FAILED)?;
            } else {
                tmp.persist(&file).map_err(|_| WRITE_FAILED)?;
            }
            (change.values, revision(&data))
        } else {
            self.read()?
        };
        if remote {
            return Ok(json!({"values":values, "path":"Local User settings", "readonly":true}));
        }
        Ok(json!({"values":values,"version":version,"path":file,"readonly":false}))
    }

    pub fn layer(&self, remote: bool, scope: &str, data: Value) -> Reply {
        let key = data["key"].as_str().ok_or(BAD_FILE)?;
        let version = data["version"]
            .as_str()
            .filter(|v| valid_version(v))
            .ok_or(BAD_FILE)?;
        check(&data["values"])?;
        let base = if remote {
            PathBuf::from("~/.fairedit")
        } else {
            self.0.clone()
        };
        let path = match scope {
            "workspace" if valid_key(key) => {
                base.join("workspaces").join(key).join("settings.json")
            }
            "remote" if remote && key.is_empty() => base.join("settings.json"),
            _ => return Err("Invalid settings scope or key.".into()),
        };
        let mut label = path.to_string_lossy().into_owned();
        if remote {
            label = label.replace('\\', "/");
        }
        Ok(json!({"values":data["values"],"version":version,"path":label,"readonly":false}))
    }
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
pub async fn settings(
    desktop: Caller,
    store: State<'_, Settings>,
    session: Option<u64>,
    scope: String,
    change: Option<Change>,
) -> Reply {
    let remote = desktop.host().is_some();
    if scope == "user" {
        let store = Settings(store.0.clone());
        return tauri::async_runtime::spawn_blocking(move || store.user(remote, change))
            .await
            .map_err(|_| "User settings unavailable.")?;
    }
    let session = session.ok_or("Open a workspace to use this scope.")?;
    let active = desktop.active(session)?;
    match scope.as_str() {
        "remote" if remote => (),
        "workspace" if !active.place.single => (),
        _ => return Err("Settings scope unavailable.".into()),
    }
    let data = server(&active.connection, &scope, change).await?;
    desktop.active(session)?;
    store.layer(remote, &scope, data)
}

pub async fn server(backend: &Backend, scope: &str, change: Option<Change>) -> Reply {
    let mut args = json!({"kind":scope});
    let op = if let Some(change) = change {
        if !valid_version(&change.version) {
            return Err(CHANGED.into());
        }
        check(&change.values)?;
        args["text"] = change.values.to_string().into();
        args["version"] = change.version.into();
        "saveSettings"
    } else {
        "readSettings"
    };
    backend.call(op, args).await
}

#[cfg(all(test, not(target_os = "ios")))]
mod tests {
    use super::*;

    #[test]
    fn user_preferences_are_local_and_versioned() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Settings(tmp.path().join("fairedit"));
        let draft = |version: &str| {
            Some(Change {
                version: version.into(),
                values: json!({"workbench.colorTheme":"Black","editor.fontSize":17,"editor.wordWrap":"on"}),
            })
        };
        assert_eq!(store.user(false, None).unwrap()["version"], "new");
        assert!(store.user(true, draft("new")).is_err());
        assert!(!store.0.exists());
        let saved = store.user(false, draft("new")).unwrap();
        assert_eq!(saved, store.user(false, None).unwrap());
        let remote = store.user(true, None).unwrap();
        assert_eq!(remote["values"], saved["values"]);
        assert_eq!(remote["readonly"], true);
        assert!(remote.get("version").is_none());
        assert!(!remote.to_string().contains(tmp.path().to_str().unwrap()));
        assert!(store.user(false, draft("new")).is_err());
        let version = saved["version"].as_str().unwrap();
        assert!(store.user(true, draft(version)).is_err());
        fs::write(store.0.join("settings.json"), b"{}").unwrap();
        assert!(store.user(false, draft(version)).is_err());
        assert_eq!(fs::read(store.0.join("settings.json")).unwrap(), b"{}");
    }

    #[test]
    fn host_settings_are_bounded_and_cannot_become_paths() {
        let store = Settings(PathBuf::from("local"));
        let valid = json!({"key":"work_fairedit_12345678","version":"new","values":{"editor.tabSize":2,"search.maxFileSize":1048576}});
        assert!(crate::protocol::reply("readSettings", &valid, 520));
        assert_eq!(
            store.layer(true, "workspace", valid.clone()).unwrap()["path"],
            "~/.fairedit/workspaces/work_fairedit_12345678/settings.json"
        );
        assert!(store.layer(true, "remote", valid.clone()).is_err());
        for key in ["../escape", "a_abc", "a/dir_12345678", "", "a_zzzzzzzz"] {
            let mut data = valid.clone();
            data["key"] = key.into();
            assert!(store.layer(true, "workspace", data).is_err());
        }
        for values in [
            json!({"editor.fontSize":9}),
            json!({"editor.tabSize":17}),
            json!({"search.maxFileSize":330000000}),
            json!({"terminal.integrated.fontSize":"large"}),
            json!({"workbench.colorTheme":"custom"}),
            json!({"search.followSymlinks":true}),
            json!({"terminal.command":"example"}),
            json!({"ssh.path":"/tmp/ssh"}),
            json!(["editor.tabSize"]),
        ] {
            let mut data = valid.clone();
            data["values"] = values;
            assert!(store.layer(true, "workspace", data).is_err());
        }
    }

    #[test]
    fn malformed_settings_survive_an_edit_attempt() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Settings(tmp.path().to_path_buf());
        let file = tmp.path().join("settings.json");
        for raw in [
            b"bad json".to_vec(),
            vec![b' '; MAX_BYTES as usize + 1],
            b"{\"unknown\":true}".to_vec(),
        ] {
            fs::write(&file, &raw).unwrap();
            assert!(store.user(false, None).is_err());
            assert!(store
                .user(
                    false,
                    Some(Change {
                        version: revision(&raw),
                        values: json!({})
                    })
                )
                .is_err());
            assert_eq!(fs::read(&file).unwrap(), raw);
        }
    }

    #[cfg(unix)]
    #[test]
    fn user_settings_refuse_symbolic_links() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Settings(tmp.path().to_path_buf());
        let other = tmp.path().join("other");
        fs::write(&other, b"{}").unwrap();
        std::os::unix::fs::symlink(&other, tmp.path().join("settings.json")).unwrap();
        assert!(store.user(false, None).is_err());
        assert!(store
            .user(
                false,
                Some(Change {
                    version: revision(b"{}"),
                    values: json!({"editor.tabSize":8})
                })
            )
            .is_err());
        assert_eq!(fs::read(other).unwrap(), b"{}");
        let locks = tempfile::tempdir().unwrap();
        let store = Settings(locks.path().to_path_buf());
        let missing = locks.path().join("missing");
        std::os::unix::fs::symlink(&missing, locks.path().join("settings.lock")).unwrap();
        assert!(store
            .user(
                false,
                Some(Change {
                    version: "new".into(),
                    values: json!({})
                })
            )
            .is_err());
        assert!(!missing.exists());
    }
}
