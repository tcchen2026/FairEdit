//! The SSH host can select a known CPU, never a local path or download URL.
//! Keep the index compiled into the client, including the digest of the XZ
//! stream shared by the two slices of a universal Mac application.
use flate2::{write::GzEncoder, Compression};
use lzma_rust2::XzReader;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};

pub const PLATFORMS: &[&str] = &[
    "amd64", "arm64", "x86", "arm6", "mips", "mipsle", "mips64le", "loong64",
];
const BAD: &str = "The bundled faird payload is incomplete or corrupt.";
const MAX_IMAGE: u64 = 16 << 20;
const MAX_ARCHIVE: u64 = 32 << 20;

#[derive(Deserialize)]
struct Manifest {
    format: u8,
    version: String,
    sha256: String,
    targets: Vec<Image>,
}

#[derive(Deserialize)]
struct Image {
    arch: String,
    offset: u64,
    size: u64,
    sha256: String,
}

#[cfg(fairedit_payload)]
const MANIFEST: &str = include_str!(env!("FAIREDIT_MANIFEST"));
#[cfg(not(fairedit_payload))]
const MANIFEST: &str = "";

#[cfg(all(fairedit_payload, any(not(target_os = "macos"), test)))]
fn archive() -> Result<std::borrow::Cow<'static, [u8]>, String> {
    Ok(std::borrow::Cow::Borrowed(include_bytes!(env!(
        "FAIREDIT_ARCHIVE"
    ))))
}

#[cfg(all(fairedit_payload, target_os = "macos", not(test)))]
fn archive() -> Result<std::borrow::Cow<'static, [u8]>, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or(BAD)?;
    let path = if dir.ends_with("Contents/MacOS") {
        dir.parent().ok_or(BAD)?.join("Resources/faird-linux.xz")
    } else {
        // The unbundled development build uses the verified build output.
        dir.join("payload/faird-linux.xz")
    };
    let mut data = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(MAX_ARCHIVE + 1).read_to_end(&mut data))
        .map_err(|_| BAD)?;
    Ok(std::borrow::Cow::Owned(data))
}

#[cfg(not(fairedit_payload))]
fn archive() -> Result<std::borrow::Cow<'static, [u8]>, String> {
    Err("This development build has no Linux payload. Run the desktop build script.".into())
}

fn unpack(data: &[u8], manifest: &Manifest, arch: &str) -> Result<(String, Vec<u8>), String> {
    if manifest.format != 1
        || manifest.version != crate::service::VERSION
        || data.len() as u64 > MAX_ARCHIVE
        || hex::encode(Sha256::digest(data)) != manifest.sha256
    {
        return Err(BAD.into());
    }
    let image = manifest
        .targets
        .iter()
        .find(|t| t.arch == arch)
        .ok_or(BAD)?;
    if image.offset > 96 << 20 || image.size == 0 || image.size > MAX_IMAGE {
        return Err(BAD.into());
    }
    // Stream past unrelated members without retaining all eight binaries.
    let mut xz = XzReader::new_mem_limit(data, false, 64 * 1024);
    let skipped =
        io::copy(&mut xz.by_ref().take(image.offset), &mut io::sink()).map_err(|_| BAD)?;
    if skipped != image.offset {
        return Err(BAD.into());
    }
    let mut raw = vec![0; image.size as usize];
    xz.read_exact(&mut raw).map_err(|_| BAD)?;
    let hash = hex::encode(Sha256::digest(&raw));
    if hash != image.sha256 {
        return Err(BAD.into());
    }
    // Even small BusyBox systems can expand a single gzip in constant space.
    let mut gzip = GzEncoder::new(Vec::new(), Compression::default());
    gzip.write_all(&raw).map_err(|e| e.to_string())?;
    Ok((hash, gzip.finish().map_err(|e| e.to_string())?))
}

pub fn upload(arch: &str, previous: &str) -> Result<Option<(String, Vec<u8>)>, String> {
    if !PLATFORMS.contains(&arch) {
        return Err("No bundled server for this host.".into());
    }
    let manifest: Manifest = serde_json::from_str(MANIFEST).map_err(|_| BAD)?;
    // A manual check of a matching image requires no XZ decoding or upload.
    if manifest
        .targets
        .iter()
        .any(|t| t.arch == arch && t.sha256 == previous)
    {
        return Ok(None);
    }
    unpack(&archive()?, &manifest, arch).map(Some)
}

#[cfg(all(test, fairedit_payload))]
mod tests {
    use super::*;
    #[test]
    fn all_bundled_uploads_round_trip() {
        let data = archive().unwrap();
        let mut manifest: Manifest = serde_json::from_str(MANIFEST).unwrap();
        assert_eq!(manifest.targets.len(), PLATFORMS.len());
        for name in PLATFORMS {
            let (digest, gzip) = upload(name, "missing").unwrap().unwrap();
            assert!(upload(name, &digest).unwrap().is_none());
            let mut elf = Vec::new();
            flate2::read::GzDecoder::new(gzip.as_slice())
                .read_to_end(&mut elf)
                .unwrap();
            assert!(elf.starts_with(b"\x7fELF"));
            assert_eq!(hex::encode(Sha256::digest(&elf)), digest);
            println!(
                "{name} {} bytes on disk, {} over SSH",
                elf.len(),
                gzip.len()
            );
        }
        assert!(upload("../other", "missing").is_err());
        assert!(unpack(&data[1..], &manifest, "amd64").is_err());
        manifest.targets[0].sha256.clear();
        assert!(unpack(&data, &manifest, "amd64").is_err());
    }
}
