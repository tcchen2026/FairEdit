use super::{send, Launch};
use std::{
    fs::{self, File, OpenOptions},
    io,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::Path,
    time::Duration,
};
use tokio::net::{UnixListener, UnixStream};

pub struct Server {
    listener: UnixListener,
    _lock: File,
    uid: u32,
}

fn check_peer(stream: UnixStream, uid: u32) -> io::Result<UnixStream> {
    if stream.peer_cred()?.uid() != uid {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(stream)
}

impl Server {
    pub async fn accept(&mut self) -> io::Result<UnixStream> {
        check_peer(self.listener.accept().await?.0, self.uid)
    }
}

pub async fn claim(launch: &Launch) -> io::Result<Option<Server>> {
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    // A short, user-specific path works across display sessions and app bundles.
    let dir = Path::new("/tmp").join(format!("fairedit-desktop-{uid}"));
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
        _ => (),
    }
    let info = dir.symlink_metadata()?;
    if !info.is_dir() || info.uid() != uid || info.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join("lock"))?;
    let path = dir.join("open.sock");
    loop {
        match lock.try_lock() {
            Ok(()) => {
                // Only the lock owner may replace a socket left by a crash.
                match fs::remove_file(&path) {
                    Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                    _ => (),
                }
                return Ok(Some(Server {
                    listener: UnixListener::bind(&path)?,
                    _lock: lock,
                    uid,
                }));
            }
            Err(fs::TryLockError::Error(e)) => return Err(e),
            Err(fs::TryLockError::WouldBlock) => (),
        }
        match UnixStream::connect(&path).await {
            Ok(client) => {
                send(check_peer(client, uid)?, launch).await?;
                return Ok(None);
            }
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) =>
            {
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            Err(e) => return Err(e),
        }
    }
}
