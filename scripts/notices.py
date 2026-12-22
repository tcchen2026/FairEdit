"""Assemble notices for a desktop build and the bundled Linux servers from the local dependency sources."""
import argparse
from collections import defaultdict
import json
import os
from pathlib import Path
from shutil import copyfile
import subprocess

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "out"
blocks = defaultdict(list)
inventory = []


def run(*cmd, cwd=ROOT, **env):
    return subprocess.check_output(cmd, cwd=cwd, encoding="utf-8",
                                   env=dict(os.environ, CGO_ENABLED="0", **env)).strip()


def include(label, base, extra=()):
    sources = [
        path for path in base.iterdir()
        if path.is_file() and path.name.lower().startswith(
            ("license", "licence", "copyright", "copying", "notice", "thirdpartynotices", "patents", "icu-license")
        )
    ]
    if not sources and not extra:
        raise ValueError(f"Missing license file for {label}")
    inventory.append(label)
    for path in sorted([*sources, *extra]):
        text = path.read_text(encoding="utf-8", errors="replace").strip()
        blocks[text].append(f"{label} / {path.name}")


def frontend():
    deps = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["dependencies"]
    seen = set()

    def add(name, modules):
        directory = (modules / name).resolve()
        if not directory.exists():
            directory = (ROOT / "node_modules" / name).resolve()
        if directory in seen or name.startswith("@types/"):
            return
        seen.add(directory)
        pkg = json.loads((directory / "package.json").read_text(encoding="utf-8"))
        include(f"npm {name} {pkg['version']}", directory)
        if name == "monaco-editor":
            include("Visual Studio Code Codicons (CC-BY-4.0)", ROOT / "notices/codicons")
        for child in pkg.get("dependencies", {}):
            add(child, directory.parent)

    for name in deps:
        add(name, ROOT / "node_modules")


def backend(targets):
    rows = set()
    for target, arch in targets:
        out = run("go", "list", "-mod=readonly", "-deps", "-f",
                  "{{if .Module}}{{.Module.Path}}|{{.Module.Version}}|{{.Module.Dir}}{{end}}",
                  ".", cwd=ROOT / "faird", GOOS=target, GOARCH=arch)
        rows.update(out.splitlines())
    for row in sorted(rows):
        name, version, directory = row.split("|")
        if version:
            include(f"Go {name} {version}", Path(directory))
    goroot = Path(run("go", "env", "GOROOT"))
    version = run("go", "env", "GOVERSION")
    # Debian packages keep the toolchain notices with their documentation.
    if (goroot / "LICENSE").exists():
        include(version, goroot)
    else:
        copyright_file = Path("/usr/share/doc") / f"golang-{version[2:].rsplit('.', 1)[0]}-go" / "copyright"
        include(version, goroot, [copyright_file])


def desktop():
    cwd = ROOT / "src-tauri"
    host = next(line[6:] for line in run("rustc", "-vV").splitlines() if line.startswith("host: "))
    target = os.environ.get("CARGO_BUILD_TARGET", host)
    tree = run("cargo", "tree", "--workspace", "--locked", "--offline", "--target", target,
               "--prefix", "none", "--edges", "normal", cwd=cwd)
    active = {tuple(row.split()[:2]) for row in tree.splitlines()}
    data = json.loads(run("cargo", "metadata", "--offline", "--locked", "--format-version", "1",
                          "--filter-platform", target, cwd=cwd))
    dirs = {p["name"]: Path(p["manifest_path"]).parent for p in data["packages"]}
    # Some crates keep license files only at the upstream workspace root.
    extras = {
        "alloc-stdlib": [dirs["alloc-no-stdlib"] / "LICENSE"],
        "selectors": [dirs["cssparser"] / "LICENSE"],
        "dlopen2": [ROOT / "notices/dlopen2/LICENSE"],
        "dlopen2_derive": [ROOT / "notices/dlopen2/LICENSE"],
    }
    if "webview2-com-sys" in dirs:
        include("Microsoft WebView2 Loader", ROOT / "notices/webview2")
    for package in data["packages"]:
        name, version = package["name"], package["version"]
        if not package["source"] or (name, "v" + version) not in active:
            continue
        label = f"Rust {name} {version} ({package['license']}) https://crates.io/crates/{name}/{version}"
        extra = extras.get(name, [])
        if package["repository"] == "https://github.com/madsmtm/objc2":
            extra = [ROOT / "notices/objc2/LICENSE.md"]
        elif package["repository"] == "https://github.com/wravery/webview2-rs":
            extra = [ROOT / "notices/webview2-rs/LICENSE"]
        include(label, Path(package["manifest_path"]).parent, extra)
    rust = Path(run("rustc", "--print", "sysroot")) / "share/doc/rust/COPYRIGHT-library.html"
    if rust.exists():
        copyfile(rust, OUT / "RUST_LIBRARY_NOTICES.html")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--shared", type=Path, help="Save the frontend and Go notices for the release runners")
    args = parser.parse_args()
    OUT.mkdir(exist_ok=True)
    shared = os.environ.get("FAIREDIT_SHARED_DIR")
    if args.shared:
        frontend()
        backend((system, arch) for system in ("linux", "darwin", "windows") for arch in ("amd64", "arm64"))
        args.shared.write_text(json.dumps({"inventory": inventory, "blocks": blocks}), encoding="utf-8")
        return
    if shared:
        data = json.loads((Path(shared) / "notices.json").read_text(encoding="utf-8"))
        inventory.extend(data["inventory"])
        blocks.update(data["blocks"])
    else:
        frontend()
        target = os.environ.get("CARGO_BUILD_TARGET", "")
        native = "windows" if "-windows-" in target else run("go", "env", "GOOS")
        arch = "arm64" if target.startswith("aarch64-") else run("go", "env", "GOARCH")
        backend({("linux", arch), (native, arch)})
    desktop()
    with (OUT / "THIRD_PARTY_NOTICES.txt").open("w", encoding="utf-8") as file:
        file.write("FairEdit third-party notices\n\n")
        for label in sorted(inventory):
            file.write(label + "\n")
        for text, labels in blocks.items():
            file.write("\n" + "=" * 78 + "\n")
            file.write("\n".join(labels) + "\n\n" + text + "\n")
    print(f"Collected license files for {len(inventory)} packages and runtimes")


if __name__ == "__main__":
    main()
