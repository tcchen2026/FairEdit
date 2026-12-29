use std::{env, path::PathBuf};

fn main() {
    let payload = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../out/payload");
    println!("cargo:rustc-check-cfg=cfg(fairedit_payload)");
    println!("cargo:rustc-cfg=fairedit_payload");
    for (var, file) in [("MANIFEST", "manifest.json"), ("ARCHIVE", "faird-linux.xz")] {
        let path = payload.join(file);
        println!("cargo:rerun-if-changed={}", path.display());
        assert!(path.is_file(), "Run ipad/prepare.sh to package Linux faird");
        println!("cargo:rustc-env=FAIREDIT_{var}={}", path.display());
    }
    println!("cargo:rerun-if-env-changed=FAIREDIT_VERSION");
}
