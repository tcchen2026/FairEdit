fn main() {
    println!("cargo:rerun-if-env-changed=FAIREDIT_VERSION");
    let version = std::env::var("FAIREDIT_VERSION")
        .unwrap_or_else(|_| format!("v{}-dev", env!("CARGO_PKG_VERSION")));
    println!("cargo:rustc-env=FAIREDIT_VERSION={version}");
    println!("cargo:rustc-check-cfg=cfg(fairedit_payload)");
    println!("cargo:rerun-if-env-changed=FAIREDIT_PAYLOAD_DIR");
    if let Some(dir) = std::env::var_os("FAIREDIT_PAYLOAD_DIR") {
        let dir = std::path::Path::new(&dir)
            .canonicalize()
            .expect("Build the faird payload first");
        for (key, name) in [
            ("FAIREDIT_MANIFEST", "manifest.json"),
            ("FAIREDIT_ARCHIVE", "faird-linux.xz"),
        ] {
            let file = dir.join(name);
            println!("cargo:rerun-if-changed={}", file.display());
            println!("cargo:rustc-env={key}={}", file.display());
        }
        println!("cargo:rustc-cfg=fairedit_payload");
    }
    tauri_build::build()
}
