//! A second launch sends one bounded, typed request to the same OS account.
//! This channel is independent of webview IPC and is never exposed over SSH.
use crate::{windows, Desktop};
use serde::{Deserialize, Serialize};
use std::{ffi::OsString, io, path::PathBuf, time::Duration};
use tauri::AppHandle;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};

#[cfg(unix)]
#[path = "instance/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "instance/windows.rs"]
mod platform;

const MAX_BYTES: usize = 256 << 10;
const WAIT: Duration = Duration::from_secs(10);

#[derive(Serialize, Deserialize)]
pub enum Launch {
    Blank,
    Local(OsString),
    Ssh {
        host: String,
        path: String,
        install: bool,
        file: Option<bool>,
        focus: Option<String>,
    },
}

impl Launch {
    pub fn desktop(self) -> Result<Desktop, String> {
        match self {
            Self::Blank => Ok(Desktop::default()),
            Self::Local(path) => {
                let path = PathBuf::from(path);
                if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
                    return Err("Select an absolute local path.".into());
                }
                Ok(Desktop::local(path))
            }
            Self::Ssh {
                host,
                path,
                install,
                file,
                focus,
            } => Desktop::ssh(host, path, install, file, focus),
        }
    }
}

async fn send(mut client: impl AsyncRead + AsyncWrite + Unpin, launch: &Launch) -> io::Result<()> {
    let request = serde_json::to_vec(launch)?;
    if request.len() > MAX_BYTES {
        return Err(io::Error::other("Open request is too large."));
    }
    client.write_u32(request.len() as u32).await?;
    client.write_all(&request).await?;
    if client.read_u8().await? != 1 {
        return Err(io::Error::other(
            "The running FairEdit could not open a window.",
        ));
    }
    Ok(())
}

async fn read(client: &mut (impl AsyncRead + Unpin)) -> io::Result<Desktop> {
    let len = client.read_u32().await? as usize;
    if len == 0 || len > MAX_BYTES {
        return Err(io::Error::other("Invalid open request length."));
    }
    let mut request = vec![0; len];
    client.read_exact(&mut request).await?;
    let launch: Launch = serde_json::from_slice(&request)?;
    launch.desktop().map_err(io::Error::other)
}

pub struct Primary(platform::Server);

pub fn claim(launch: &Launch) -> io::Result<Option<Primary>> {
    tauri::async_runtime::block_on(async {
        timeout(WAIT, platform::claim(launch))
            .await?
            .map(|s| s.map(Primary))
    })
}

impl Primary {
    pub fn listen(mut self, app: AppHandle) {
        tauri::async_runtime::spawn(async move {
            loop {
                let mut client = match self.0.accept().await {
                    Ok(client) => client,
                    Err(error) => {
                        eprintln!("Open request failed: {error}");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                let Ok(Ok(desktop)) = timeout(Duration::from_secs(2), read(&mut client)).await
                else {
                    continue;
                };
                let app = app.clone();
                let result =
                    tauri::async_runtime::spawn_blocking(move || windows::open(&app, desktop))
                        .await;
                let ok = matches!(result, Ok(Ok(())));
                let _ = timeout(Duration::from_secs(1), client.write_u8(u8::from(ok))).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    #[test]
    fn launch_paths_remain_local_and_bounded() {
        let path = std::env::current_dir().unwrap().join("a b | c");
        let launch = Launch::Local(path.clone().into_os_string());
        tauri::async_runtime::block_on(async {
            let (client, mut server) = duplex(2048);
            let task = tauri::async_runtime::spawn(async move {
                let desktop = read(&mut server).await.unwrap();
                assert!(desktop.remote.is_none());
                assert_eq!(desktop.startup.lock().unwrap().take(), Some(path));
                server.write_u8(1).await.unwrap();
            });
            send(client, &launch).await.unwrap();
            task.await.unwrap();
            let (mut client, mut server) = duplex(32);
            client.write_u32(MAX_BYTES as u32 + 1).await.unwrap();
            assert!(read(&mut server).await.is_err());
        });
        assert!(Launch::Local("relative".into()).desktop().is_err());
    }
}
