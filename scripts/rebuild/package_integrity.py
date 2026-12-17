"""Read-only release checks for package.ps1. Never run an installer."""
import os
from pathlib import Path
import re
import stat
import sys
from zipfile import ZipFile


# Match at any byte offset, including inside a PE section. Omitting the first
# or last zero of the wide prefix covers both UTF-16 byte orders. Double
# separators occur in escaped Windows paths. Never print the path we found.
_USERS = re.compile(rb":[\\/]+users[\\/]|:\x00(?:[\\/]\x00)+u\x00s\x00e\x00r\x00s\x00[\\/]", re.I)


def reject_user_paths(data, label):
    if _USERS.search(data):
        raise ValueError(f"Windows user path in {label}")
    # A build machine may put its profile outside the standard Users folder.
    profile = os.environ.get("USERPROFILE", "").rstrip("\\/")
    if not profile:
        return
    for sep in ("\\", "/", "\\\\"):
        prefix = profile.replace("/", "\\").replace("\\", sep)
        for encoding in ("utf-8", "utf-16-le", "utf-16-be"):
            if prefix.encode(encoding) in data:
                raise ValueError(f"Build profile path in {label}")


def _compare(a, b, label):
    while True:
        chunk = a.read(1 << 20)
        if chunk != b.read(1 << 20):
            raise ValueError(f"Byte mismatch in {label}")
        if not chunk:
            return


def verify_archive(folder, expected_names):
    files = list(folder.iterdir())
    if sorted(p.name for p in files) != sorted(expected_names):
        raise ValueError("Unexpected release directory contents")
    if any(p.is_symlink() or not p.is_file() for p in files):
        raise ValueError("Expected only regular release files")
    with ZipFile(str(folder) + ".zip") as archive:
        entries = archive.infolist()
        # Compare complete names, with multiplicity. A basename check would
        # allow nested entries and duplicates in place of missing files.
        if sorted(e.orig_filename for e in entries) != sorted(p.name for p in files):
            raise ValueError("ZIP file list differs from the release directory")
        for entry in entries:
            path = folder / entry.filename
            if (entry.filename != entry.orig_filename or stat.S_ISLNK(entry.external_attr >> 16)
                    or entry.file_size != path.stat().st_size):
                raise ValueError("Invalid ZIP entry or size")
            with archive.open(entry) as zipped, path.open("rb") as staged:
                _compare(zipped, staged, path.name)


def verify_payloads(extracted, supplied):
    for name in ("legere.exe", "nsis/legere.exe"):
        with (extracted / name).open("rb") as fresh, (supplied / name).open("rb") as previous:
            _compare(fresh, previous, name)


if __name__ == "__main__":
    command, *paths = sys.argv[1:]
    if command == "privacy" and paths:
        for file in map(Path, paths):
            reject_user_paths(file.read_bytes(), file.name)
    elif command == "archive" and len(paths) > 1:
        verify_archive(Path(paths[0]), paths[1:])
    elif command == "payloads" and len(paths) == 2:
        verify_payloads(*map(Path, paths))
    else:
        raise SystemExit("Expected privacy FILE... | archive FOLDER NAME... | payloads FRESH SUPPLIED")
