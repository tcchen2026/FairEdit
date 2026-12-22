"""Check the app bundle and document types on any build host."""
from pathlib import Path
import plistlib
import runpy
import struct
import tempfile
import unittest


PACKAGING = Path(__file__).resolve().parents[1] / "packaging/macos"


class MacBundleTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="FairEdit bundle ")
        self.addCleanup(temp.cleanup)
        out = Path(temp.name)
        (out / "payload").mkdir()
        (out / "payload/manifest.json").write_text('{"version":"v2026.02.08-111111"}')
        for name in ["fairedit", "faird", "THIRD_PARTY_NOTICES.txt", "payload/faird-linux.xz"]:
            (out / name).write_bytes(name.encode())
        self.app = out / "FairEdit.app"
        runpy.run_path(str(PACKAGING / "bundle.py"))["stage"](out, self.app)
        self.info = plistlib.loads((self.app / "Contents/Info.plist").read_bytes())

    def test_bundle(self):
        self.assertEqual(self.info["CFBundleIdentifier"], "dev.fairedit.desktop")
        self.assertEqual(self.info["CFBundleDisplayName"], "FairEdit")
        self.assertEqual(self.info["CFBundleVersion"], "2026.2.8")
        programs = self.app / "Contents/MacOS"
        self.assertEqual((programs / self.info["CFBundleExecutable"]).read_bytes(), b"fairedit")
        self.assertEqual((programs / "faird").read_bytes(), b"faird")
        resources = self.app / "Contents/Resources"
        self.assertEqual((resources / "LICENSE.txt").read_bytes(), (PACKAGING.parents[1] / "LICENSE").read_bytes())
        self.assertTrue((resources / self.info["CFBundleIconFile"]).read_bytes().startswith(b"icns"))
        self.assertEqual((resources / "faird-linux.xz").read_bytes(), b"payload/faird-linux.xz")

    def test_finder_can_offer_the_editor_without_claiming_ownership(self):
        extensions = set()
        for doc in self.info["CFBundleDocumentTypes"]:
            self.assertEqual(doc["CFBundleTypeRole"], "Editor")
            self.assertEqual(doc["LSHandlerRank"], "Alternate")
            self.assertTrue(doc["LSItemContentTypes"])
            for ext in doc["CFBundleTypeExtensions"]:
                self.assertRegex(ext, "^[a-z0-9]+$")
                self.assertNotIn(ext, extensions)
                extensions.add(ext)
        self.assertTrue({"md", "c", "cpp", "hpp", "h", "js", "ts"}.issubset(extensions))
        imported = self.info["UTImportedTypeDeclarations"]
        self.assertFalse(any(item["UTTypeIdentifier"].startswith("public.") for item in imported))
        tags = {item["UTTypeIdentifier"]: item["UTTypeTagSpecification"]["public.filename-extension"]
                for item in imported}
        self.assertIn("ts", tags["com.microsoft.typescript"])
        self.assertNotIn("UTExportedTypeDeclarations", self.info)

    def test_folder_service_is_limited_to_finder(self):
        service, = self.info["NSServices"]
        self.assertEqual(service["NSMenuItem"], {"default": "Open with FairEdit"})
        self.assertEqual(service["NSMessage"], "openWithFairEdit")
        self.assertEqual(service["NSPortName"], self.info["CFBundleName"])
        self.assertEqual(service["NSSendFileTypes"], ["public.folder"])
        self.assertEqual(service["NSRequiredContext"]["NSApplicationIdentifier"], "com.apple.finder")
        self.assertNotIn("NSSendTypes", service)
        self.assertNotIn("NSExtension", self.info)

    def test_drag_install_layout(self):
        disk = runpy.run_path(str(PACKAGING / "dmg-settings.py"),
                              init_globals={"defines": {"app": str(self.app)}})
        self.assertEqual(disk["files"], [str(self.app)])
        self.assertEqual(disk["symlinks"], {"Applications": "/Applications"})
        for option in ("hide_extensions", "hide"):
            self.assertNotIn(self.app.name, disk.get(option, []))
        self.assertEqual(set(disk["icon_locations"]), {self.app.name, "Applications"})
        self.assertTrue(Path(disk["icon"]).is_file())
        background = PACKAGING.parents[1] / disk["background"]
        width, height = disk["window_rect"][1]
        for scale, img in [(1, background), (2, background.with_name("background@2x.png"))]:
            self.assertEqual(struct.unpack_from(">II", img.read_bytes(), 16),
                             (width * scale, height * scale))
        left, right = (disk["icon_locations"][item] for item in (self.app.name, "Applications"))
        self.assertGreater(right[0] - left[0], disk["icon_size"])
        self.assertEqual(left[1], right[1])


if __name__ == "__main__":
    unittest.main()
