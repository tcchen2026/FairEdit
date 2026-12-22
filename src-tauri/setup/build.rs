use std::{env, fs, path::PathBuf, process::Command};

include!("files.rs");

fn main() {
    println!("cargo:rerun-if-changed=../tauri.conf.json");
    println!("cargo:rerun-if-env-changed=FAIREDIT_VERSION");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let config: serde_json::Value =
        serde_json::from_slice(&fs::read("../tauri.conf.json").unwrap()).unwrap();
    let mut types = Vec::new();
    for doc in config["bundle"]["fileAssociations"].as_array().unwrap() {
        for ext in doc["ext"].as_array().unwrap() {
            let ext = ext.as_str().unwrap();
            assert!(
                !ext.is_empty()
                    && ext
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            );
            types.push((ext, doc["name"].as_str().unwrap()));
        }
    }
    types.sort_unstable();
    assert!(!types.is_empty() && types.windows(2).all(|p| p[0].0 != p[1].0));
    fs::write(out.join("types.rs"), format!("&{types:?}")).unwrap();
    let version = env::var("FAIREDIT_VERSION").unwrap_or_else(|_| "v0.0.0-dev".into());
    println!("cargo:rustc-env=FAIREDIT_VERSION={version}");
    if env::var_os("CARGO_CFG_WINDOWS").is_none() {
        return;
    }

    // The uninstaller is built first, then embedded alongside the desktop.
    println!("cargo:rerun-if-env-changed=FAIREDIT_SETUP_DIR");
    println!("cargo:rerun-if-changed=files.rs");
    let mut payload = String::from("&[\n");
    if let Some(input) = env::var_os("FAIREDIT_SETUP_DIR") {
        let dir = PathBuf::from(input).canonicalize().unwrap();
        for &name in FILES {
            let file = dir.join(name);
            println!("cargo:rerun-if-changed={}", file.display());
            let data = if name == "RUST_LIBRARY_NOTICES.html" && !file.try_exists().unwrap() {
                "None".to_string()
            } else {
                assert!(file.metadata().unwrap().len() > 0, "{name} is empty");
                format!("Some(include_bytes!({file:?}))")
            };
            payload.push_str(&format!("({name:?}, {data}),\n"));
        }
    }
    payload.push(']');
    fs::write(out.join("payload.rs"), payload).unwrap();

    for path in ["setup.rc", "setup.manifest", "../icons/icon.ico"] {
        println!("cargo:rerun-if-changed={path}");
    }
    let mut grid = String::new();
    for (i, (ext, _)) in types.iter().enumerate() {
        let (x, y) = (12 + i % 6 * 51, 30 + i / 6 * 18);
        grid.push_str(&format!(
            "AUTOCHECKBOX \".{ext}\", {}, {x}, {y}, 50, 13\n",
            1000 + i
        ));
    }
    fs::write(out.join("extensions.rc"), grid).unwrap();
    let bottom = 33 + types.len().div_ceil(6) * 18;
    let numbers: Vec<u16> = version[1..]
        .split('-')
        .next()
        .unwrap()
        .split('.')
        .map(|n| n.parse().unwrap())
        .collect();
    let [year, month, day] = numbers[..] else {
        panic!("Invalid release version")
    };
    fs::write(out.join("version.h"), format!(
        "#define BUILD_LABEL \"{version}\"\n#define FILE_VERSION {year},{month},{day},0\n#define GRID_BOTTOM {bottom}\n"
    )).unwrap();
    let windres = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "x86_64" => "x86_64-w64-mingw32-windres",
        "aarch64" => "aarch64-w64-mingw32-windres",
        arch => panic!("Unsupported Windows installer architecture: {arch}"),
    };
    for bin in ["fairedit-setup", "fairedit-uninstall"] {
        let obj = out.join(format!("{bin}.o"));
        let mut cmd = Command::new(windres);
        if bin == "fairedit-uninstall" {
            cmd.arg("-DUNINSTALLER");
        }
        assert!(cmd
            .arg("-I")
            .arg(&out)
            .args(["-i", "setup.rc", "-O", "coff", "-o"])
            .arg(&obj)
            .status()
            .expect("Run MinGW windres")
            .success());
        println!("cargo:rustc-link-arg-bin={bin}={}", obj.display());
    }
}
