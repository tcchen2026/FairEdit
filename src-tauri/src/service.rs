//! Both native clients use the same fixed commands, release policy and verified Linux images.
use crate::payload::{upload, PLATFORMS};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

pub const PROBE: &str = include_str!("probe.sh");
pub const INSTALL: &str = include_str!("install.sh");
pub const BRIDGE: &str = "exec \"$HOME/.fairedit/faird\" --bridge";

#[derive(Clone, Default)]
pub struct Cancellation(Arc<AtomicBool>);

impl Cancellation {
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }

    pub fn check(&self) -> Result<(), String> {
        if self.0.load(Ordering::Acquire) {
            return Err("SSH setup cancelled.".into());
        }
        Ok(())
    }
}

fn digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub const VERSION: &str = env!("FAIREDIT_VERSION");

// The six hex digits identify the source. UTC days alone order releases.
pub fn release_day(label: &str) -> Result<&str, String> {
    if label == "v0.1.0-dev" {
        return Ok("0000.00.00");
    }
    let invalid = "Invalid FairEdit build label.";
    if label.len() != 18
        || !label.is_ascii()
        || !label.starts_with('v')
        || &label[5..6] != "."
        || &label[8..9] != "."
        || &label[11..12] != "-"
        || !label[12..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(invalid.into());
    }
    let number = |s: &str| -> Result<u32, String> {
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid.into());
        }
        s.parse().map_err(|_| invalid.into())
    };
    let year = number(&label[1..5])?;
    let month = number(&label[6..8])?;
    let day = number(&label[9..11])?;
    let last = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        _ => 0,
    };
    if year == 0 || day == 0 || day > last {
        return Err(invalid.into());
    }
    Ok(&label[1..11])
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Update {
    Automatic,
    Manual,
}

struct Probe<'a> {
    arch: &'a str,
    previous: &'a str,
    server: Option<&'a str>,
}

impl Probe<'_> {
    fn deploy(&self, client: &str, install: bool, mode: Update) -> Result<bool, String> {
        let client = release_day(client)?;
        match self.server {
            None if !install => Err(
                "No remote faird. Enable installation in the SSH dialog or use --install.".into(),
            ),
            None => Ok(true),
            Some(label) => {
                let server = release_day(label)?;
                if mode == Update::Manual && server > client {
                    return Err("The remote service is newer. Update FairEdit first.".into());
                }
                Ok(server < client || mode == Update::Manual)
            }
        }
    }
}

pub fn platform(data: &str) -> Option<String> {
    let mut fields = data.split_ascii_whitespace();
    if fields.next()? != "FEOS" {
        return None;
    }
    let os = match fields.next()? {
        "Darwin" => "macOS",
        "FreeBSD" => "FreeBSD",
        "Linux" => "Linux",
        "Windows" => "Windows",
        "Other" => "Unsupported Unix",
        _ => return None,
    };
    let arch = fields.next()?;
    if arch.len() > 32
        || !arch
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        || fields.next().is_some()
    {
        return None;
    }
    Some(format!("{os} {arch}"))
}

fn probe_result(data: &str) -> Result<Probe<'_>, String> {
    let fields: Vec<_> = data.split_whitespace().collect();
    let ["FE1", arch, previous, label] = fields.as_slice() else {
        return Err(
            "Unexpected SSH startup output. Check non-interactive shell initialization.".into(),
        );
    };
    if !PLATFORMS.contains(arch) && *arch != "unsupported" {
        return Err("Invalid remote architecture.".into());
    }
    let server = match (*previous, *label) {
        ("missing", "-") => None,
        (hash, label) if digest(hash) => {
            release_day(label)?;
            Some(label)
        }
        _ => return Err("Invalid remote installation metadata.".into()),
    };
    Ok(Probe {
        arch,
        previous,
        server,
    })
}

// Only checked digests and our build label can enter the installer command.
// The remote path always travels inside a framed request after startup.
pub fn install_plan(
    probe: &str,
    install: bool,
    mode: Update,
    cancel: &Cancellation,
) -> Result<Option<(String, Vec<u8>)>, String> {
    if let Some(name) = platform(probe) {
        return Err(format!(
            "Detected {name}. Remote workspaces currently require Linux."
        ));
    }
    let info = probe_result(probe)?;
    if !info.deploy(VERSION, install, mode)? {
        return Ok(None);
    }
    cancel.check()?;
    let previous = info.previous;
    let Some((hash, data)) = upload(info.arch, previous)? else {
        return Ok(None);
    };
    let script = INSTALL.replace('\'', "'\\''");
    let cmd = format!("/bin/sh -c '{script}' install {hash} {previous} {VERSION}");
    // Once publication starts, finish both the executable and its stamp.
    cancel.check()?;
    Ok(Some((cmd, data)))
}

pub fn installed(result: &str) -> Result<bool, String> {
    if result.trim() != "FE1 installed" {
        return Err("Installation could not be verified.".into());
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remote_selection_is_bounded() {
        let missing = probe_result("FE1 arm64 missing -\n").unwrap();
        assert_eq!(missing.arch, "arm64");
        assert!(missing
            .deploy("v2026.12.21-acb012", true, Update::Automatic)
            .unwrap());
        assert!(missing
            .deploy("v2026.12.21-acb012", false, Update::Automatic)
            .is_err());
        for value in [
            "FE1 ../other missing -",
            "FE1 arm64 invalid -",
            "FE1 arm64 missing v2026.12.21-abcdef",
            "banner FE1 amd64 missing -",
        ] {
            assert!(probe_result(value).is_err())
        }
        let unsupported = probe_result("FE1 unsupported missing -").unwrap();
        assert!(upload(unsupported.arch, "missing").is_err());
    }

    #[test]
    fn only_older_days_get_an_update() {
        let local = "v2026.12.21-555555";
        for (remote, update) in [
            ("v2026.12.20-ffffff", true),
            ("v2026.12.21-000000", false),
            ("v2026.12.21-555555", false),
            ("v2026.12.21-ffffff", false),
            ("v2026.12.22-000000", false),
            ("v2027.01.01-000000", false),
        ] {
            let reply = format!("FE1 arm64 {} {remote}", "a".repeat(64));
            let server = probe_result(&reply).unwrap();
            for install in [false, true] {
                assert_eq!(
                    server.deploy(local, install, Update::Automatic).unwrap(),
                    update,
                    "{remote}"
                );
            }
        }
    }
    #[test]
    fn manual_update_allows_same_day_without_downgrading_or_enabling_install() {
        let local = "v2026.12.21-555555";
        let request = |label: &str| {
            let reply = format!("FE1 arm64 {} {label}", "a".repeat(64));
            probe_result(&reply)
                .unwrap()
                .deploy(local, false, Update::Manual)
        };
        assert!(request("v2026.12.20-123456").unwrap());
        assert!(request("v2026.12.21-ffffff").unwrap());
        assert!(request("v2026.12.22-000000").is_err());
        assert!(probe_result("FE1 arm64 missing -")
            .unwrap()
            .deploy(local, false, Update::Manual)
            .is_err());
    }

    #[test]
    fn labels_are_valid_calendar_dates_and_fixed_hex_ids() {
        assert!(release_day("v2024.02.29-123abc").is_ok());
        for v in [
            "v2026.02.29-123abc",
            "v2025.13.01-123abc",
            "v2026.10.10-xyz000",
            "v2026.12.21-0",
            "v2026/12/21-ffffff",
            "v2026.12.00-abcdef",
        ] {
            assert!(release_day(v).is_err(), "{v}");
        }
    }
}
