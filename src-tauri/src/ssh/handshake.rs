//! Classify the SSH implementation without requesting a session channel.
//! Windows OpenSSH identifies itself in the server version string. Other
//! servers receive a Unix platform probe after successful key exchange.
use super::{Cancellation, Target};
use std::{
    io::{BufRead, BufReader, Read},
    process::Stdio,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hint {
    Windows,
    ProbeUnix,
}

impl Hint {
    fn parse(ident: &[u8]) -> Option<Self> {
        if ident.is_empty()
            || ident.len() > 255
            || !ident[0].is_ascii_graphic()
            || !ident.iter().all(|b| matches!(b, 32..=126))
        {
            return None;
        }
        Some(
            if ident.windows(7).any(|s| s.eq_ignore_ascii_case(b"windows")) {
                Self::Windows
            } else {
                Self::ProbeUnix
            },
        )
    }
}

// Ignore unrelated diagnostics, including pre-identification lines. Require
// completed key exchange with the trusted host before acting on any hint.
// Never send raw SSH logs, banners or local paths to the WebView.
fn read_hint(stderr: impl Read) -> Option<Hint> {
    const IDENT: &[u8] = b"debug1: Remote protocol version 2.0, remote software version ";
    let mut hint = None;
    let mut reader = BufReader::new(stderr.take(128 * 1024));
    let mut line = Vec::new();
    loop {
        line.clear();
        reader.read_until(b'\n', &mut line).ok()?;
        let line = line.strip_suffix(b"\n")?;
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if let Some(ident) = line.strip_prefix(IDENT) {
            if hint.is_some() {
                return None;
            }
            hint = Some(Hint::parse(ident)?);
        } else if line == b"debug1: SSH2_MSG_NEWKEYS received" {
            return hint;
        }
    }
}

impl Target {
    pub fn handshake(&self, cancel: &Cancellation) -> Result<Hint, String> {
        cancel.check()?;
        // -N disables remote commands, shell and subsystem requests. Set the
        // log level via config so -v is not propagated to ProxyJump children.
        let mut child = self
            .command()?
            .args(["-N", "-oLogLevel=DEBUG1", "--"])
            .arg(&self.host)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Cannot start OpenSSH: {e}"))?;
        let stderr = child.stderr.take().unwrap();
        let (tx, rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let _ = tx.send(read_hint(stderr));
        });
        let until = Instant::now() + Duration::from_secs(12);
        let result = loop {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Err(mpsc::RecvTimeoutError::Timeout)
                    if Instant::now() < until && cancel.check().is_ok() =>
                {
                    continue
                }
                result => break result,
            }
        };
        let _ = child.kill();
        let _ = child.wait();
        cancel.check()?;
        result
            .map_err(|_| "SSH handshake timed out.")?
            .ok_or_else(|| format!(
                "Could not verify the SSH handshake with {}. Check the host key and OpenSSH configuration.",
                self.host
            ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_valid_identifications_before_requesting_a_shell() {
        for s in [
            "OpenSSH_for_Windows_7.7",
            "OpenSSH_9.6 WINDOWS",
            "ssh_windows_1.0",
        ] {
            assert_eq!(Hint::parse(s.as_bytes()), Some(Hint::Windows));
        }
        for s in [
            "OpenSSH_10.0p2 Debian-7+deb13u4",
            "OpenSSH_9.9p2 FreeBSD-20250218",
            "OpenSSH_9.9p2",
            "dropbear_2025.88",
        ] {
            assert_eq!(Hint::parse(s.as_bytes()), Some(Hint::ProbeUnix));
        }
        for s in ["", " ", " invalid", "invalid\rline", &"x".repeat(256)] {
            assert_eq!(Hint::parse(s.as_bytes()), None);
        }
    }

    #[test]
    fn require_one_identity_and_a_completed_key_exchange() {
        let ident = "debug1: Remote protocol version 2.0, remote software version OpenSSH_for_Windows_7.7\r\n";
        let done = "debug1: SSH2_MSG_NEWKEYS received\r\n";
        let noise = format!("debug1: kex_exchange_identification: banner line 0: {ident}");
        assert_eq!(
            read_hint(format!("{noise}{ident}{done}").as_bytes()),
            Some(Hint::Windows)
        );
        for s in [
            format!("{noise}{done}"),
            format!("{ident}{ident}{done}"),
            ident.to_owned(),
            format!("{}{}{}", "x".repeat(128 * 1024), ident, done),
        ] {
            assert_eq!(read_hint(s.as_bytes()), None);
        }
    }
}
