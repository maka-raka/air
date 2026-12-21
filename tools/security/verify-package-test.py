"""Negative packaging regression cases, independent of the production tarball."""
import importlib.util
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("verify_package", Path(__file__).with_name("verify-package.py"))
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)


class PackageGateTest(unittest.TestCase):
    def archive(self, extra=None, omit=None):
        files = {name: b"fixture" for name in verifier.ROOT_FILES | verifier.TEMPLATE_FILES}
        files["package.json"] = json.dumps({"bin": {"air": "dist/src/cli.js"}}).encode()
        files["dist/src/cli.js"] = b"#!/usr/bin/env node\n"
        if omit:
            files.pop(omit)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "fixture.tgz"
            with tarfile.open(path, "w:gz") as archive:
                for name, contents in files.items():
                    entry = tarfile.TarInfo("package/" + name)
                    entry.mode = 0o755
                    entry.size = len(contents)
                    archive.addfile(entry, io.BytesIO(contents))
                if extra:
                    archive.addfile(extra, io.BytesIO(b""))
            verifier.verify(path)

    def test_valid_package(self):
        self.archive()

    def test_rejects_secret_and_test_files(self):
        for name in ("package/.env", "package/templates/.env", "package/dist/src/cli.test.js", "package/../secret"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.archive(tarfile.TarInfo(name))

    def test_rejects_links_and_duplicates(self):
        link = tarfile.TarInfo("package/dist/src/redirect.js")
        link.type = tarfile.SYMTYPE
        link.linkname = "/etc/passwd"
        for entry in (link, tarfile.TarInfo("package/package.json")):
            with self.assertRaises(ValueError):
                self.archive(entry)

    def test_rejects_missing_bin(self):
        with self.assertRaises(ValueError):
            self.archive(omit="dist/src/cli.js")


if __name__ == "__main__":
    unittest.main()
