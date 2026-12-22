//! A user picks one local file in a native dialog for each transfer. The SSH
//! peer and the WebView never supply a local path or receive a local handle.
use crate::{backend::Backend, pick, protocol, Caller, Pick};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, WebviewWindow};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWriteExt},
};

const CHUNK: usize = 256 << 10;
const MAX_SIZE: u64 = (1 << 53) - 1;
const CANCELLED: &str = "Transfer cancelled.";
const INVALID: &str = "Invalid download data.";
const EXISTS: &str = "A file already exists at the destination. Choose another name.";
static NEXT: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct Transfers {
    active: Mutex<Option<u64>>,
    cancelled: AtomicBool,
}
struct Transfer<'a> {
    owner: &'a Transfers,
    progress: Channel<Value>,
    last: Option<Instant>,
}

impl Transfers {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    fn begin(&self, session: u64, progress: Channel<Value>) -> Result<Transfer<'_>, String> {
        let mut current = self.active.lock().unwrap();
        if current.is_some() {
            return Err("Another transfer is in progress.".into());
        }
        self.cancelled.store(false, Ordering::Release);
        *current = Some(session);
        Ok(Transfer {
            owner: self,
            progress,
            last: None,
        })
    }
}

impl Drop for Transfer<'_> {
    fn drop(&mut self) {
        *self.owner.active.lock().unwrap() = None;
    }
}

impl Transfer<'_> {
    fn check(&self) -> Result<(), String> {
        if self.owner.cancelled.load(Ordering::Acquire) {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }

    fn update(&mut self, done: u64, total: u64) -> Result<(), String> {
        self.check()?;
        if done == total
            || self
                .last
                .is_none_or(|when| when.elapsed() >= Duration::from_millis(100))
        {
            self.progress
                .send(json!({"done":done,"total":total}))
                .map_err(|_| CANCELLED)?;
            self.last = Some(Instant::now());
        }
        Ok(())
    }
}

fn suggested_name(remote: &str) -> String {
    let name = remote.rsplit('/').next().unwrap_or("");
    if name.is_empty()
        || name.starts_with('.')
        || name.len() > 200
        || name.ends_with(['.', ' '])
        || name.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
    {
        "download.bin".into()
    } else {
        name.into()
    }
}

fn local_error(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::AlreadyExists {
        EXISTS.into()
    } else {
        format!("Local file error: {}", e.kind())
    }
}

fn read_block(reply: &Value, expected: u64, length: usize) -> Result<Vec<u8>, String> {
    if reply["offset"].as_str() != Some(expected.to_string().as_str()) || length > CHUNK {
        return Err(INVALID.into());
    }
    let block = STANDARD
        .decode(reply["bytes"].as_str().ok_or(INVALID)?)
        .map_err(|_| INVALID)?;
    if block.len() != length {
        return Err("The remote file changed or the download was incomplete.".into());
    }
    Ok(block)
}

async fn download(
    job: &mut Transfer<'_>,
    server: &Backend,
    local: PathBuf,
    remote: &str,
    size: u64,
    version: &str,
) -> Result<(), String> {
    match fs::symlink_metadata(&local).await {
        Ok(_) => return Err(EXISTS.into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(local_error(e)),
    }
    let dir = local.parent().ok_or("Select a local file.")?.to_path_buf();
    let temp = tauri::async_runtime::spawn_blocking(move || tempfile::NamedTempFile::new_in(dir))
        .await
        .map_err(|_| "Cannot create a local temporary file.")?
        .map_err(local_error)?;
    let (file, tmp) = temp.into_parts();
    let mut dest = fs::File::from_std(file);
    let mut offset = 0;
    let mut batch = Instant::now();
    job.update(0, size)?;
    while offset < size {
        // Leave room for the terminal and editor within the 64 MiB/s SSH
        // input budget. Two MiB of raw bytes become about 2.67 MiB of JSON.
        if offset != 0 && offset % (2 << 20) == 0 {
            if let Some(delay) = Duration::from_micros(62_500).checked_sub(batch.elapsed()) {
                tokio::time::sleep(delay).await;
            }
            batch = Instant::now();
        }
        job.check()?;
        let length = (size - offset).min(CHUNK as u64) as usize;
        let reply = server
            .call(
                "read",
                json!({"path":remote,"offset":offset,"length":length,"version":version}),
            )
            .await?;
        job.check()?;
        let bytes = read_block(&reply, offset, length)?;
        dest.write_all(&bytes).await.map_err(local_error)?;
        offset += length as u64;
        job.update(offset, size)?;
    }
    dest.flush().await.map_err(local_error)?;
    dest.sync_all().await.map_err(local_error)?;
    drop(dest);
    let end = server
        .call("stat", json!({"path":remote,"version":version}))
        .await?;
    if end["version"] != version
        || end["size"].as_str().and_then(|s| s.parse::<u64>().ok()) != Some(size)
    {
        return Err("File changed during download.".into());
    }
    job.check()?;
    tauri::async_runtime::spawn_blocking(move || {
        tmp.persist_noclobber(local)
            .map_err(|e| local_error(e.error))
    })
    .await
    .map_err(|_| "Cannot publish the local file.")?
}

async fn upload(
    job: &mut Transfer<'_>,
    server: &Backend,
    local: &Path,
    dir: &str,
) -> Result<(), String> {
    let name = local
        .file_name()
        .and_then(|p| p.to_str())
        .filter(|s| protocol::relative(s))
        .ok_or("Choose a file with a valid UTF-8 name.")?;
    let remote = if dir == "." {
        name.to_owned()
    } else {
        format!("{dir}/{name}")
    };
    if !fs::symlink_metadata(local)
        .await
        .map_err(local_error)?
        .is_file()
    {
        return Err("Select a regular file.".into());
    }
    let mut source = fs::File::open(local).await.map_err(local_error)?;
    let info = source.metadata().await.map_err(local_error)?;
    let size = info.len();
    if !info.is_file() || size > MAX_SIZE {
        return Err("Unsupported file or size.".into());
    }
    let modified = info.modified().map_err(local_error)?;
    let token = NEXT.fetch_add(1, Ordering::Relaxed).to_string();
    job.update(0, size)?;
    let result = async {
        server
            .call(
                "uploadBegin",
                json!({"path":remote,"token":token,"total":size}),
            )
            .await?;
        let mut buf = vec![0u8; CHUNK];
        let mut offset = 0;
        while offset < size {
            job.check()?;
            let length = (size - offset).min(CHUNK as u64) as usize;
            source
                .read_exact(&mut buf[..length])
                .await
                .map_err(local_error)?;
            job.check()?;
            server
                .call(
                    "uploadWrite",
                    json!({"offset":offset,"bytes":STANDARD.encode(&buf[..length]),"token":token}),
                )
                .await?;
            offset += length as u64;
            job.update(offset, size)?;
        }
        let end = source.metadata().await.map_err(local_error)?;
        if end.len() != size || end.modified().map_err(local_error)? != modified {
            return Err("File changed during upload.".into());
        }
        job.check()?;
        server.call("uploadFinish", json!({"token":token})).await?;
        Ok(())
    }
    .await;
    if result.is_err() && !server.closed() {
        let _ = server.call("uploadCancel", json!({"token":token})).await;
    }
    result
}

#[tauri::command]
pub async fn transfer(
    desktop: Caller,
    window: WebviewWindow,
    session: u64,
    direction: String,
    path: String,
    progress: Channel<Value>,
) -> Result<bool, String> {
    let host = desktop.host().ok_or("Transfers require SSH.")?;
    let active = desktop.active(session)?;
    let mut job = desktop.transfers.begin(session, progress)?;
    let server = &active.connection;
    match direction.as_str() {
        "upload" if !active.place.single && (path == "." || protocol::relative(&path)) => {
            let kind = Pick::Upload(format!("Upload a local file to {host}"));
            let Some(local) = pick(window, kind, None).await? else {
                return Ok(false);
            };
            desktop.active(session)?;
            upload(&mut job, server, &local, &path).await?;
        }
        "download"
            if protocol::relative(&path)
                && (!active.place.single || active.place.file.as_deref() == Some(&path)) =>
        {
            let info = server.call("stat", json!({"path":path})).await?;
            let version = info["version"].as_str().ok_or(INVALID)?;
            let size = info["size"]
                .as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .filter(|n| *n <= MAX_SIZE)
                .ok_or(INVALID)?;
            job.check()?;
            let kind = Pick::Download(
                format!("Download from {host} ({size} bytes)"),
                suggested_name(&path),
            );
            let Some(local) = pick(window, kind, None).await? else {
                return Ok(false);
            };
            desktop.active(session)?;
            download(&mut job, server, local, &path, size, version).await?;
        }
        _ => return Err("Unavailable transfer.".into()),
    }
    Ok(true)
}

#[tauri::command]
pub fn cancel_transfer(desktop: Caller, session: u64) {
    let current = desktop.transfers.active.lock().unwrap();
    if *current == Some(session) {
        desktop.transfers.cancel()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggestions_are_never_paths() {
        assert_eq!(suggested_name("remote/file.md"), "file.md");
        for name in [
            "dir/..",
            "dir/.hidden",
            "C:\\test.exe",
            "dir/file:stream",
            "dir/control\n",
            "dir/fake\u{202e}name",
        ] {
            assert_eq!(suggested_name(name), "download.bin");
        }
    }

    #[test]
    fn only_one_transfer_owns_the_dialog() {
        let owner = Transfers::default();
        let job = owner.begin(1, Channel::new(|_| Ok(()))).unwrap();
        assert!(owner.begin(2, Channel::new(|_| Ok(()))).is_err());
        owner.cancelled.store(true, Ordering::Release);
        assert!(job.check().is_err());
        drop(job);
        assert!(owner
            .begin(2, Channel::new(|_| Ok(())))
            .unwrap()
            .check()
            .is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn bounded_binary_roundtrip_and_failure_cleanup() {
        use std::process::{Command, Stdio};
        let child = Command::new("python3")
            .args(["-B", "../tests/transfer_peer.py"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let server = Backend::new(child, Channel::new(|_| Ok(())), true);
        let owner = Transfers::default();
        let mut job = owner.begin(1, Channel::new(|_| Ok(()))).unwrap();
        let root = tempfile::tempdir().unwrap();
        let input = root.path().join("source.bin");
        let output = root.path().join("download.bin");
        let n = (CHUNK * 9 + 719) as u64;
        let original = (0..n).map(|i| (i * 19) as u8).collect::<Vec<_>>();
        std::fs::write(&input, &original).unwrap();
        tauri::async_runtime::block_on(async {
            let links = tempfile::tempdir().unwrap();
            let source_link = links.path().join("alias.bin");
            let dangling = links.path().join("dangling");
            std::os::unix::fs::symlink(&input, &source_link).unwrap();
            std::os::unix::fs::symlink(&output, &dangling).unwrap();
            assert!(upload(&mut job, &server, &source_link, "incoming")
                .await
                .is_err());
            for alias in [source_link, dangling] {
                assert_eq!(
                    download(
                        &mut job,
                        &server,
                        alias.clone(),
                        "remote.bin",
                        n,
                        "snapshot"
                    )
                    .await
                    .unwrap_err(),
                    EXISTS
                );
                assert!(alias.is_symlink());
            }
            assert!(!output.exists());
            upload(&mut job, &server, &input, "incoming").await.unwrap();
            download(
                &mut job,
                &server,
                output.clone(),
                "remote.bin",
                n,
                "snapshot",
            )
            .await
            .unwrap();
            assert_eq!(std::fs::read(&output).unwrap(), original);
            assert!(download(
                &mut job,
                &server,
                input.clone(),
                "remote.bin",
                n,
                "snapshot"
            )
            .await
            .is_err());
            assert_eq!(std::fs::read(&input).unwrap(), original);
            for bad in ["cancel", "short", "wrong-offset", "changed", "disconnect"] {
                owner.cancelled.store(bad == "cancel", Ordering::Release);
                let target = root.path().join(bad);
                assert!(
                    download(&mut job, &server, target.clone(), bad, n, "snapshot")
                        .await
                        .is_err(),
                    "{bad}"
                );
                assert!(!target.exists(), "{bad}");
                assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 2, "{bad}");
            }
        });
    }
}
