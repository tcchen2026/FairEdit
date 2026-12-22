"""Exercise the manual release logic without contacting GitHub or compiling packages."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import appimage, release


class AppImageTest(unittest.TestCase):
    def test_runtime_hash_on_cache_hit_and_download(self):
        data = b"test runtime"
        bad = data[:-1] + b"!"
        for machine in appimage.RUNTIMES:
            with self.subTest(machine=machine), tempfile.TemporaryDirectory() as folder:
                out = Path(folder)
                cached = out / f"runtime-{machine}-{appimage.VERSION}"
                cached.write_bytes(data)
                with patch.object(appimage, "OUT", out), patch.dict(
                    appimage.RUNTIMES, {machine: hashlib.sha256(data).hexdigest()}
                ), patch("subprocess.run") as fetch:
                    self.assertEqual(appimage.runtime_bytes(machine, out), data)
                    fetch.assert_not_called()
                    cached.write_bytes(bad)
                    (out / "runtime").write_bytes(bad)
                    with self.assertRaisesRegex(ValueError, "SHA-256"):
                        appimage.runtime_bytes(machine, out)
                    fetch.assert_called_once()
                    (out / "runtime").write_bytes(data)
                    self.assertEqual(appimage.runtime_bytes(machine, out), data)
                    self.assertEqual(cached.read_bytes(), data)


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)
        self.env = {}
        self.tag = "v2026.12.21-abcdef"
        self.commit = "abcdef" + "0" * 34
        for name, key in release.ASSETS.items():
            file = self.folder / name
            if name.endswith(".zip"):
                with ZipFile(file, "w") as archive:
                    archive.writestr("FairEditSetup.exe", b"sample setup")
            else:
                file.write_bytes(name.encode())
            self.env[key] = hashlib.sha256(file.read_bytes()).hexdigest()
        env = patch.dict(os.environ, self.env)
        env.start()
        self.addCleanup(env.stop)
        self.files = release.downloads(self.folder)
        self.draft = {
            "isDraft": True,
            "targetCommitish": self.commit,
            "assets": [dict(name=f.name, size=f.stat().st_size,
                            digest="sha256:" + self.env[release.ASSETS[f.name]]) for f in self.files],
        }

    def attempt(self, mode, responses, success=False):
        with patch.object(release, "gh", side_effect=responses) as gh:
            if success:
                release.publish(self.files, self.tag, self.commit, mode)
            else:
                with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                    release.publish(self.files, self.tag, self.commit, mode)
                self.assertNotIn("edit", [c.args[0] for c in gh.call_args_list])
        return [c.args for c in gh.call_args_list]

    def test_release_and_prerelease(self):
        for mode, flag in [("prerelease", "--prerelease"), ("release", "--latest")]:
            calls = self.attempt(mode, [subprocess.CalledProcessError(1, "gh"), "",
                                        json.dumps(self.draft), ""], True)
            self.assertEqual([c[0] for c in calls], ["view", "create", "view", "edit"])
            self.assertIn("--draft", calls[1])
            self.assertIn(self.commit, calls[1])
            for artifact in self.files:
                self.assertIn(str(artifact), calls[1])
            self.assertEqual(calls[-1], ("edit", self.tag, "--draft=false", flag))

    def test_build_and_existing_releases_never_publish(self):
        self.assertEqual(self.attempt("build", []), [])
        self.assertEqual(len(self.attempt("release", ['{"id":"existing"}'])), 1)

    def test_failed_upload_and_partial_or_mismatched_draft(self):
        missing = subprocess.CalledProcessError(1, "gh")
        self.attempt("release", [missing, subprocess.CalledProcessError(2, "gh")])
        assets = self.draft["assets"]
        for change in [{"isDraft": False}, {"targetCommitish": "another"},
                       {"assets": assets[1:]}, {"assets": assets + assets[:1]},
                       {"assets": [dict(assets[0], digest="sha256:" + "0" * 64), *assets[1:]]}]:
            self.attempt("release", [missing, "", json.dumps({**self.draft, **change})])

    def test_both_arm64_downloads_are_required(self):
        self.assertEqual(len(self.files), 5)
        for name in ("FairEdit-Linux-arm64.AppImage", "FairEdit-Windows-arm64.zip"):
            with self.subTest(name=name):
                path = self.folder / name
                data = path.read_bytes()
                path.unlink()
                with self.assertRaisesRegex(ValueError, "Missing release asset"):
                    release.downloads(self.folder)
                path.write_bytes(data)

    def test_wrong_archive_contents(self):
        for installer in self.folder.glob("FairEdit-Windows-*.zip"):
            with self.subTest(name=installer.name):
                original = installer.read_bytes()
                with ZipFile(installer, "a") as archive:
                    archive.writestr("extra.dll", b"unexpected")
                digest = hashlib.sha256(installer.read_bytes()).hexdigest()
                with patch.dict(os.environ, {release.ASSETS[installer.name]: digest}):
                    with self.assertRaisesRegex(ValueError, "FairEditSetup"):
                        release.downloads(self.folder)
                installer.write_bytes(original)

    def test_changed_download(self):
        self.files[0].write_bytes(b"wrong artifact")
        with self.assertRaisesRegex(ValueError, "changed"):
            release.downloads(self.folder)


if __name__ == "__main__":
    unittest.main()
