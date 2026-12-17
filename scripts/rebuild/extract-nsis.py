"""Extract our Tauri x64 program without launching the generated NSIS setup.

Only handle the solid LZMA format used by this repository's pinned bundler.
No installer-supplied name or directory is used. Verify the resulting bytes
against the tested executable with verify-payload.mjs before running any file.
"""
from pathlib import Path
import lzma
import struct
import sys

from package_integrity import reject_user_paths


def extract(setup, standalone, output):
    raw = setup.read_bytes()
    sig = bytes.fromhex("efbeadde") + b"NullsoftInst"
    first = raw.index(sig) - 4
    if first < 0 or first % 512 or raw.count(sig) != 1:
        raise ValueError("Unexpected NSIS signature")
    header_size, archive_size = struct.unpack_from("<II", raw, first + 20)
    if archive_size < 33 or first + archive_size > len(raw):
        raise ValueError("Invalid archive size")
    stream = raw[first + 28:first + archive_size]
    # NSIS stores five LZMA property bytes followed by the compressed data.
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_ALONE, memlimit=64 << 20)
    block = decoder.decompress(stream[:5] + b"\xff" * 8 + stream[5:], max_length=256 << 20)
    if not decoder.eof or struct.unpack_from("<I", block)[0] != header_size:
        raise ValueError("Unexpected or incomplete solid layout")
    reject_user_paths(block, "expanded NSIS archive")
    size = standalone.stat().st_size
    prefix = struct.pack("<I", size) + b"MZ"
    if block.count(prefix) != 1:
        raise ValueError("Expected exactly one application payload of the tested size")
    start = block.index(prefix) + 4
    data = block[start:start+size]
    if len(data) != size or data.count(b"__TAURI_BUNDLE_TYPE_VAR_") != 1:
        raise ValueError("Missing Tauri payload or bundle marker")
    with output.open("xb") as result:
        result.write(data)


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: extract-nsis.py setup.exe legere.exe new-file.exe")
    extract(*(Path(arg) for arg in sys.argv[1:]))
