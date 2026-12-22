//! The installer and uninstaller share the list of owned files and the same
//! replacement procedure. No user data or repository belongs to this list.
use std::{fs, io, path::Path};

#[cfg(windows)]
mod registry;
#[cfg(windows)]
pub mod shell;

include!("../files.rs");
pub const TYPES: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/types.rs"));
pub const VERSION: &str = env!("FAIREDIT_VERSION");
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub fn action(previous: Option<&str>, current: &str) -> &'static str {
    match previous {
        None => "Install",
        Some(v) if v.split('-').next() == current.split('-').next() => "Reinstall",
        Some(_) => "Update",
    }
}

fn regular(path: &Path, directory: bool) -> Result<bool> {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(format!("Cannot install through a link at {}.", path.display()).into());
        }
    }
    if !(if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    }) {
        return Err(format!("Unexpected file type at {}.", path.display()).into());
    }
    Ok(true)
}

/// Write the entire release on the target volume before touching a live file.
/// A missing payload removes that file, including optional notices from an old build.
pub fn replace(
    dir: &Path,
    changes: &[(&str, Option<&[u8]>)],
    register: impl FnOnce() -> Result<()>,
) -> Result<()> {
    if !regular(dir, true)? {
        fs::create_dir(dir)?;
    }
    let stage = tempfile::Builder::new().prefix(".setup-").tempdir_in(dir)?;
    let old = stage.path().join("previous");
    fs::create_dir(&old)?;
    for &(name, data) in changes {
        let path = dir.join(name);
        if regular(&path, false)? {
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .share_mode(0)
                    .open(&path)
                    .map_err(|e| {
                        format!("Close FairEdit and try again.\n\nCannot replace {name}. {e}")
                    })?;
            }
        }
        if let Some(bytes) = data {
            fs::write(stage.path().join(name), bytes)?;
        }
    }
    let mut moves = Vec::new();
    let result = (|| {
        let mut relocate = |from, to| -> io::Result<()> {
            fs::rename(&from, &to)?;
            moves.push((from, to));
            Ok(())
        };
        for &(name, data) in changes {
            let path = dir.join(name);
            if path.try_exists()? {
                relocate(path.clone(), old.join(name))?;
            }
            if data.is_some() {
                relocate(stage.path().join(name), path)?;
            }
        }
        register()
    })();
    if let Err(error) = result {
        let mut restored = true;
        for (from, to) in moves.into_iter().rev() {
            restored &= fs::rename(to, from).is_ok();
        }
        if !restored {
            let recovery = stage.keep();
            return Err(format!(
                "{error}\n\nRecover the previous files from {}.",
                recovery.display()
            )
            .into());
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_day_is_a_reinstall() {
        let current = "v2026.12.09-111aaa";
        assert_eq!(action(None, current), "Install");
        assert_eq!(action(Some("v2026.12.09-ff00bb"), current), "Reinstall");
        assert_eq!(action(Some("v2026.12.08-ff00bb"), current), "Update");
    }

    #[test]
    fn registration_failure_restores_the_entire_file_set() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        fs::write(dir.join("a"), b"old").unwrap();
        fs::write(dir.join("b"), b"retired").unwrap();
        let result = replace(
            dir,
            &[("a", Some(b"new")), ("c", Some(b"extra")), ("b", None)],
            || {
                assert_eq!(fs::read(dir.join("a"))?, b"new");
                assert!(dir.join("c").is_file());
                assert!(!dir.join("b").exists());
                Err("registration failed".into())
            },
        );
        assert!(result.is_err());
        assert_eq!(fs::read(dir.join("a")).unwrap(), b"old");
        assert_eq!(fs::read(dir.join("b")).unwrap(), b"retired");
        assert_eq!(dir.read_dir().unwrap().count(), 2);
    }

    #[test]
    fn a_directory_at_an_owned_path_stops_the_update() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        fs::write(dir.join("a"), b"old").unwrap();
        fs::create_dir(dir.join("b")).unwrap();
        assert!(replace(dir, &[("a", Some(b"new")), ("b", None)], || Ok(())).is_err());
        assert_eq!(fs::read(dir.join("a")).unwrap(), b"old");
        assert!(dir.join("b").is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn refuse_linked_files_and_directories() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let link = dir.join("link");
        std::os::unix::fs::symlink(dir, &link).unwrap();
        assert!(replace(&link, &[("a", Some(b"new"))], || Ok(())).is_err());
        assert!(replace(dir, &[("link", None)], || Ok(())).is_err());
        assert!(!dir.join("a").exists());
        assert!(link.is_symlink());
    }
}
