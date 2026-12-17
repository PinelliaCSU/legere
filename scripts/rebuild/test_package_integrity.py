"""Synthetic release tests. No compiler, WiX, installer or desktop launch."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from package_integrity import reject_user_paths, verify_archive, verify_payloads


class ReleaseIntegrity(unittest.TestCase):
    def setUp(self):
        base = Path(__file__).resolve().parents[2] / ".tmp" / "rebuild"
        base.mkdir(parents=True, exist_ok=True)
        temp = TemporaryDirectory(dir=base, prefix="package-test-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.folder = self.root / "Legere-v1.3.0 test"
        self.folder.mkdir()
        self.files = {"legere.exe": b"app", "setup.exe": b"nsis", "test.msi": b"msi",
                      "SHA256SUMS.txt": b"checksums\n"}
        for name, data in self.files.items():
            (self.folder / name).write_bytes(data)

    def write_zip(self, entries):
        with ZipFile(str(self.folder) + ".zip", "w", compression=ZIP_DEFLATED) as archive:
            for name, data in entries:
                archive.writestr(name, data)

    def test_correct_zip(self):
        self.write_zip(reversed(list(self.files.items())))
        verify_archive(self.folder, self.files)

    def test_substituted_zip_same_size(self):
        for name in self.files:
            with self.subTest(file=name):
                files = dict(self.files)
                files[name] = b"x" * len(files[name])
                self.write_zip(files.items())
                with self.assertRaisesRegex(ValueError, "Byte mismatch"):
                    verify_archive(self.folder, self.files)

    def test_duplicate_replacing_another_entry(self):
        entries = list(self.files.items())
        entries[-1] = entries[0]
        with self.assertWarns(UserWarning):
            self.write_zip(entries)
        with self.assertRaisesRegex(ValueError, "ZIP file list"):
            verify_archive(self.folder, self.files)

    def test_nested_paths(self):
        for name in ("other/legere.exe", "../legere.exe", r"..\legere.exe"):
            with self.subTest(file=name):
                files = dict(self.files)
                files[name] = files.pop("legere.exe")
                self.write_zip(files.items())
                with self.assertRaisesRegex(ValueError, "ZIP file list"):
                    verify_archive(self.folder, self.files)

    def test_hidden_extra_even_when_in_both(self):
        files = dict(self.files)
        files["private.db"] = b"synthetic"
        (self.folder / "private.db").write_bytes(files["private.db"])
        self.write_zip(files.items())
        with self.assertRaisesRegex(ValueError, "directory contents"):
            verify_archive(self.folder, self.files)

    def test_symlink_in_zip(self):
        files = dict(self.files)
        symlink = ZipInfo("legere.exe")
        symlink.external_attr = 0o120777 << 16
        files[symlink] = files.pop("legere.exe")
        self.write_zip(files.items())
        with self.assertRaisesRegex(ValueError, "Invalid ZIP entry"):
            verify_archive(self.folder, self.files)

    def test_payload_from_another_extraction(self):
        fresh, supplied = self.root / "fresh", self.root / "supplied"
        for path in (fresh, supplied):
            (path / "nsis").mkdir(parents=True)
            (path / "legere.exe").write_bytes(b"MZ-MSI")
            (path / "nsis/legere.exe").write_bytes(b"MZ-NSS")
        verify_payloads(fresh, supplied)
        for name in ("legere.exe", "nsis/legere.exe"):
            with self.subTest(file=name):
                (supplied / name).write_bytes(b"MZ-old")
                with self.assertRaisesRegex(ValueError, "Byte mismatch"):
                    verify_payloads(fresh, supplied)
                (supplied / name).write_bytes((fresh / name).read_bytes())

    @patch.dict("os.environ", USERPROFILE=r"X:\Profiles\测试员")
    def test_user_path_privacy(self):
        for encoding in ("utf-8", "utf-16-le", "utf-16-be"):
            for path in (r"C:\Users\test-user\.cargo", "E:/uSerS/test-user",
                         r"D:\\Users\\test-user", r"X:\Profiles\测试员\repo"):
                with self.subTest(encoding=encoding, path=path):
                    data = b"MZ\xff" + path.encode(encoding) + b"\x00"
                    with self.assertRaises(ValueError) as caught:
                        reject_user_paths(data, "sample.exe")
                    self.assertNotIn("test-user", str(caught.exception))
                    self.assertNotIn("测试员", str(caught.exception))
            reject_user_paths(r"R:\build\legere\src\lib.rs".encode(encoding), "sample.exe")


if __name__ == "__main__":
    unittest.main()
