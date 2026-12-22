#!/usr/bin/env python3
"""Stage a universal macOS application with one shared Linux payload."""
import json
from pathlib import Path
import plistlib
from shutil import copy2
import struct
import sys

ROOT = Path(__file__).resolve().parents[2]


def app_icon():
    entries = bytearray()
    for kind, size in [
        ("icp5", 32), ("icp6", 64), ("ic07", 128), ("ic08", 256), ("ic09", 512),
        ("ic11", 32), ("ic12", 64), ("ic13", 256), ("ic14", 512), ("ic10", 1024),
    ]:
        name = "icon.png" if size == 128 else f"icon-{size}.png"
        png = (ROOT / "src-tauri/icons" / name).read_bytes()
        if struct.unpack_from(">II", png, 16) != (size, size):
            raise ValueError(f"Invalid dimensions for {name}")
        entries.extend(struct.pack(">4sI", kind.encode(), len(png) + 8))
        entries.extend(png)
    return struct.pack(">4sI", b"icns", len(entries) + 8) + entries


def document_types(types):
    documents, imports = [], []
    for item in types:
        documents.append({
            "CFBundleTypeName": item["name"],
            "CFBundleTypeExtensions": item["ext"],
            "CFBundleTypeRole": item["role"],
            "LSHandlerRank": item["rank"],
            "LSItemContentTypes": item["contentTypes"],
        })
        # Supply filename tags for formats a clean Mac may not know.
        # Keep system types and other applications' exports authoritative.
        for uti in item["contentTypes"]:
            if not uti.startswith("public.") and uti not in {
                "com.netscape.javascript-source", "com.sun.java-source",
            }:
                imports.append({
                    "UTTypeIdentifier": uti,
                    "UTTypeDescription": item["name"],
                    "UTTypeConformsTo": ["public.plain-text"],
                    "UTTypeTagSpecification": {"public.filename-extension": item["ext"]},
                })
    return {"CFBundleDocumentTypes": documents, "UTImportedTypeDeclarations": imports}


def stage(artifacts, app):
    config = json.loads((ROOT / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
    contents = app / "Contents"
    programs = contents / "MacOS"
    resources = contents / "Resources"
    programs.mkdir(parents=True)
    resources.mkdir()
    for program in ["fairedit", "faird"]:
        copy2(artifacts / program, programs)
    copy2(artifacts / "payload/faird-linux.xz", resources)
    copy2(ROOT / "LICENSE", resources / "LICENSE.txt")
    copy2(artifacts / "THIRD_PARTY_NOTICES.txt", resources)
    for source in artifacts.glob("RUST_LIBRARY_NOTICES.html"):
        copy2(source, resources)
    (resources / "FairEdit.icns").write_bytes(app_icon())
    manifest = json.loads((artifacts / "payload/manifest.json").read_text(encoding="utf-8"))
    version = ".".join(str(int(n)) for n in manifest["version"][1:11].split("."))
    info = {
        "CFBundleDevelopmentRegion": "en",
        "CFBundleDisplayName": config["productName"],
        "CFBundleExecutable": "fairedit",
        "CFBundleIconFile": "FairEdit.icns",
        "CFBundleIdentifier": config["identifier"],
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": config["productName"],
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": version,
        "CFBundleVersion": version,
        "LSApplicationCategoryType": "public.app-category.developer-tools",
        "LSMinimumSystemVersion": "13.0",
        "NSHighResolutionCapable": True,
        "NSSupportsAutomaticGraphicsSwitching": True,
        "NSServices": [{
            "NSMenuItem": {"default": "Open with FairEdit"},
            "NSMessage": "openWithFairEdit",
            "NSPortName": config["productName"],
            "NSSendFileTypes": ["public.folder"],
            "NSRequiredContext": {"NSApplicationIdentifier": "com.apple.finder"},
        }],
        **document_types(config["bundle"]["fileAssociations"]),
    }
    (contents / "Info.plist").write_bytes(plistlib.dumps(info))


if __name__ == "__main__":
    stage(Path(sys.argv[1]), Path(sys.argv[2]))
