//! The desktop uses OpenSSH for network transport. All commands are fixed here, and
//! workspace paths travel inside the framed protocol after login.
mod handshake;
use crate::service::{install_plan, installed, platform, BRIDGE, PROBE};
pub use crate::service::{Cancellation, Update};
use std::{
    io::{Read, Write},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

// OpenSSH starts this only once the requested port is listening. It lasts
// until the desktop closes its input.
const FORWARD: &str = "exec /bin/sh -c 'echo FEF1; exec cat >/dev/null'";
pub const FORWARDING: &[u8] = b"FEF1";

#[derive(Clone)]
pub struct Target {
    pub host: String,
    pub path: String,
    pub install: bool,
}

fn lists_forwards(config: &str) -> bool {
    let keys = ["localforward ", "remoteforward ", "dynamicforward "];
    config
        .lines()
        .any(|line| keys.iter().any(|key| line.starts_with(key)))
}

impl Target {
    pub fn new(host: String, path: String, install: bool) -> Result<Self, String> {
        let mut parts = host.split('@');
        let valid = |s: &str| {
            !s.is_empty()
                && !s.starts_with('-')
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        };
        if host.len() > 255
            || !valid(parts.next().unwrap_or_default())
            || parts.next().is_some_and(|p| !valid(p))
            || parts.next().is_some()
        {
            return Err(
                "Enter an SSH alias, host or user@host. Configure custom ports in SSH config."
                    .into(),
            );
        }
        if path.starts_with('-') || path.len() > 4096 || path.chars().any(char::is_control) {
            return Err("Invalid remote workspace path.".into());
        }
        Ok(Self {
            host,
            path,
            install,
        })
    }

    fn command(&self) -> Result<Command, String> {
        let mut command = self.client()?;
        command.arg("-oClearAllForwardings=yes");
        Ok(command)
    }

    fn client(&self) -> Result<Command, String> {
        #[cfg(windows)]
        let ssh = {
            use std::os::windows::ffi::OsStringExt;
            use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
            let mut buf = [0u16; 1024];
            // The system API returns the UTF-16 length excluding the NUL.
            let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
            if n == 0 || n >= buf.len() {
                return Err("Cannot locate the Windows system directory.".into());
            }
            std::path::PathBuf::from(std::ffi::OsString::from_wide(&buf[..n]))
                .join("OpenSSH/ssh.exe")
        };
        #[cfg(not(windows))]
        let ssh = "/usr/bin/ssh";
        let mut command = crate::background_command(ssh);
        command.args([
            "-T",
            "-oControlMaster=no",
            "-S",
            "none",
            "-oBatchMode=yes",
            "-oStrictHostKeyChecking=yes",
            "-oUpdateHostKeys=no",
            "-oForwardAgent=no",
            "-oForwardX11=no",
            "-oTunnel=no",
            "-oPermitLocalCommand=no",
            "-oRemoteCommand=none",
            "-oConnectTimeout=8",
            "-oServerAliveInterval=10",
            "-oServerAliveCountMax=3",
        ]);
        Ok(command)
    }

    fn spawn(&self, command: &str) -> Result<Child, String> {
        self.command()?
            .arg("--")
            .arg(&self.host)
            .arg(command)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Cannot start OpenSSH: {e}"))
    }

    // OpenSSH clears either every forward or none. This connection keeps the
    // requested port, so check configures_ports before starting it.
    pub fn forward(&self, route: &[String; 2]) -> Result<Child, String> {
        self.client()?
            .args([
                "-oClearAllForwardings=no",
                "-oExitOnForwardFailure=yes",
                "-oGatewayPorts=no",
                "-oLogLevel=INFO",
            ])
            .args(route)
            .arg("--")
            .arg(&self.host)
            .arg(FORWARD)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Cannot start OpenSSH: {e}"))
    }

    // Print the resolved configuration without connecting to the host.
    pub fn configures_ports(&self) -> Result<bool, String> {
        let mut child = self
            .client()?
            .args(["-G", "--"])
            .arg(&self.host)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Cannot start OpenSSH: {e}"))?;
        let output = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let mut data = String::new();
            if output.take(256 << 10).read_to_string(&mut data).is_ok() {
                let _ = tx.send(data);
            }
        });
        let config = rx.recv_timeout(Duration::from_secs(5));
        let _ = child.kill();
        let _ = child.wait();
        config
            .ok()
            .filter(|text| text.lines().any(|line| line.starts_with("hostname ")))
            .map(|text| lists_forwards(&text))
            .ok_or_else(|| "Cannot read the SSH configuration for this host.".into())
    }

    // Read and write concurrently with the deadline. A silent or excessively
    // noisy peer cannot hold the UI thread or grow the bootstrap buffer.
    fn exchange(
        &self,
        command: &str,
        body: Vec<u8>,
        timeout: u64,
        cancel: &Cancellation,
    ) -> Result<String, String> {
        cancel.check()?;
        let mut child = self.spawn(command)?;
        let mut input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let _ = input.write_all(&body);
        });
        thread::spawn(move || {
            let mut data = String::new();
            if output.take(513).read_to_string(&mut data).is_ok() && data.len() <= 512 {
                let _ = tx.send(data);
            }
        });
        let until = Instant::now() + Duration::from_secs(timeout);
        while Instant::now() < until && cancel.check().is_ok() {
            match child.try_wait() {
                Ok(None) => thread::sleep(Duration::from_millis(20)),
                Ok(Some(s)) if s.success() => {
                    return rx
                        .recv_timeout(Duration::from_secs(1))
                        .map_err(|_| "Invalid SSH bootstrap response.".into())
                }
                Ok(Some(s)) if s.code() == Some(255) => {
                    return Err(format!(
                        "SSH to {} failed. Verify the host key and non-interactive login with OpenSSH.",
                        self.host
                    ));
                }
                Ok(Some(_)) => {
                    return Err("Remote setup failed. Check Linux tools, permissions and ownership of ~/.fairedit (0700).".into());
                }
                Err(_) => break,
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        cancel.check()?;
        Err("SSH bootstrap timed out.".into())
    }

    pub fn detect(&self) -> Result<String, String> {
        let cancel = Cancellation::default();
        let hint = self.handshake(&cancel)?;
        if hint == handshake::Hint::Windows {
            return Ok("Windows (architecture unknown)".into());
        }
        let data = self.exchange(
            "/bin/sh -s -- platform",
            PROBE.as_bytes().to_vec(),
            15,
            &cancel,
        )?;
        platform(&data).ok_or_else(|| "Invalid remote platform.".into())
    }

    fn require_linux_host(&self, cancel: &Cancellation) -> Result<(), String> {
        if self.handshake(cancel)? == handshake::Hint::Windows {
            return Err("SSH reports Windows. Remote workspaces require Linux.".into());
        }
        Ok(())
    }

    // This runs over a separate SSH transport. Publishing a binary never
    // sends a command to the attached daemon or restarts its terminals.
    pub fn ensure_service(&self, mode: Update, cancel: &Cancellation) -> Result<bool, String> {
        self.require_linux_host(cancel)?;
        let probe = self.exchange("/bin/sh -s", PROBE.as_bytes().to_vec(), 15, cancel)?;
        let Some((cmd, data)) = install_plan(&probe, self.install, mode, cancel)? else {
            return Ok(false);
        };
        let result = self.exchange(&cmd, data, 90, &Cancellation::default())?;
        installed(&result)
    }

    pub fn connect(&self, resuming: bool, cancel: &Cancellation) -> Result<Child, String> {
        if resuming {
            self.require_linux_host(cancel)?;
        } else {
            self.ensure_service(Update::Automatic, cancel)?;
        }
        cancel.check()?;
        self.spawn(BRIDGE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn endpoint_is_an_operand() {
        for host in ["rpi", "user@host.local", "10.1.2.3", "pi-5"] {
            assert!(Target::new(host.into(), "~/src folder".into(), false).is_ok())
        }
        for host in [
            "",
            "-V",
            "a b",
            "x/y",
            "a@-x",
            "two@at@signs",
            "@host",
            "a\nb",
        ] {
            assert!(Target::new(host.into(), "~".into(), false).is_err())
        }
    }
    #[test]
    fn only_a_forwarding_connection_keeps_its_ports() {
        let target = Target::new("host".into(), "".into(), false).unwrap();
        let args = |command: Command| -> Vec<String> {
            let args = command.get_args();
            args.map(|a| a.to_string_lossy().into_owned()).collect()
        };
        let clear = |list: &[String]| {
            let options = list.iter().filter(|a| a.contains("ClearAllForwardings"));
            options.cloned().collect::<Vec<_>>()
        };
        assert_eq!(
            clear(&args(target.command().unwrap())),
            ["-oClearAllForwardings=yes"]
        );
        // The caller decides, because OpenSSH honours the first value.
        assert!(clear(&args(target.client().unwrap())).is_empty());
        assert!(lists_forwards(
            "user pi\nremoteforward 9000 [localhost]:9000\n"
        ));
        assert!(!lists_forwards(
            "clearallforwardings no\npermitremoteopen any\n"
        ));
    }
}
