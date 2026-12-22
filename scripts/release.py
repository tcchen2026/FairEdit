#!/usr/bin/env python3
"""Publish all five desktop downloads from a new GitHub draft."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
ASSETS = {
    "FairEdit-Linux-x86_64.AppImage": "APPIMAGE_SHA256",
    "FairEdit-Linux-arm64.AppImage": "APPIMAGE_ARM64_SHA256",
    "FairEdit-Windows-x64.zip": "INSTALLER_SHA256",
    "FairEdit-Windows-arm64.zip": "INSTALLER_ARM64_SHA256",
    "FairEdit-macOS.dmg": "DMG_SHA256",
}


def downloads(folder):
    files = []
    for name, key in ASSETS.items():
        file = folder / name
        if file.is_symlink() or not file.is_file() or not file.stat().st_size:
            raise ValueError(f"Missing release asset: {name}")
        with file.open("rb") as src:
            if hashlib.file_digest(src, "sha256").hexdigest() != os.environ[key]:
                raise ValueError(f"Artifact changed after packaging: {name}")
        if name.endswith(".zip"):
            with ZipFile(file) as package:
                if package.namelist() != ["FairEditSetup.exe"] or package.testzip() is not None:
                    raise ValueError("Expected a ZIP containing only FairEditSetup.exe")
        files.append(file)
    return files


def gh(*args):
    return subprocess.check_output(["gh", "release", *args], cwd=ROOT, text=True).strip()


def publish(files, tag, commit, mode):
    if mode not in ("release", "prerelease"):
        raise ValueError("Expected release or prerelease")
    try:
        gh("view", tag, "--json", "id")
    except subprocess.CalledProcessError:
        pass
    else:
        raise ValueError(f"Release {tag} exists. Inspect it before retrying.")
    pre = mode == "prerelease"
    notes = (
        "Each download includes the eight Linux SSH servers.\n\n"
        "- Linux (x86-64 or ARM64) requires glibc 2.35 or later, GTK 3 and WebKitGTK 4.1. Make the AppImage executable before opening it.\n"
        "- On Windows (x64 or ARM64), extract the ZIP and run FairEditSetup.exe. The editor uses WebView2.\n"
        "- On macOS 13 or later, open the DMG and drag FairEdit into Applications."
    )
    gh("create", tag, *map(str, files), "--draft", "--target", commit, "--title", "FairEdit " + tag,
       "--prerelease=" + str(pre).lower(), "--notes", notes)
    draft = json.loads(gh("view", tag, "--json", "isDraft,targetCommitish,assets"))
    if not draft["isDraft"] or draft["targetCommitish"] != commit:
        raise ValueError("Expected a draft for the current commit.")
    uploaded = {asset["name"]: asset for asset in draft["assets"]}
    if uploaded.keys() != ASSETS.keys() or len(draft["assets"]) != len(ASSETS):
        raise ValueError("The draft is incomplete or changed. Inspect it before publishing.")
    for file in files:
        asset = uploaded[file.name]
        expected = "sha256:" + os.environ[ASSETS[file.name]]
        if asset["size"] != file.stat().st_size or asset.get("digest") != expected:
            raise ValueError(f"Uploaded asset does not match the build: {file.name}")
    print(gh("edit", tag, "--draft=false", "--prerelease" if pre else "--latest"))


def main():
    commit = os.environ["GITHUB_SHA"]
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    if head != commit:
        raise ValueError("Release commit does not match the checked out source")
    tag = subprocess.check_output(["scripts/current-tree-version.sh"], cwd=ROOT, text=True).strip()
    previous = subprocess.run(["git", "show-ref", "--quiet", "--verify", "refs/tags/" + tag], cwd=ROOT)
    if previous.returncode != 1:
        raise ValueError(f"Tag {tag} already exists or could not be checked")
    publish(downloads(ROOT / "out/release"), tag, commit, os.environ["MODE"])


if __name__ == "__main__":
    main()
