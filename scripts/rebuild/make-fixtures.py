#!/usr/bin/env python3
"""Generate reproducible Legere PDF fixtures using Python 3.8+ stdlib only."""
import argparse
import hashlib
import io
import json
import os
import zlib
from pathlib import Path

# Older than the scanner's 2 s stability window. Content and mtimes are repeatable.
MTIME = 1577836800
TARGET = 900


def geometry(kind, page):
    if kind == "poster":
        return 8000, 9000, 0
    if kind == "mixed":
        fixed = {1: (595, 842, 0), 3: (595, 1000, 0), 899: (595, 842, 90),
                 900: (842, 595, 0), 901: (1440, 720, 0), 902: (612, 792, 270)}
        if page in fixed:
            return fixed[page]
        if page % 23 == 0:
            return 595, 842, 90
        if page % 17 == 0:
            return 1224, 792, 0
        if page % 7 == 0:
            return 612, 792, 0
    return 595, 842, 0


def draw(x, y, size, content):
    literal = content.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    return f"BT /F1 {size} Tf {x} {y} Td ({literal}) Tj ET\n"


def content_stream(kind, label, page, width, height, padded, plate=False):
    if kind == "poster":
        parts = ["0.55 0.68 0.76 RG 2 w\n"]
        for x in range(0, width, 500):
            for y in range(0, height, 500):
                parts.append(f"{x} {y} 500 500 re S\n")
                parts.append(draw(x + 30, y + 225, 26, f"X{x:04d} Y{y:04d}"))
        parts += [f"0.1 0.3 0.5 RG 4 w 0 0 m {width} {height} l S\n",
                  draw(40, height - 80, 36, "POSTERGRID 8000 x 9000")]
    else:
        target = kind == "mixed" and page == TARGET
        title = "DEEPANCHOR" if target else label
        parts = ["0.04 0.14 0.23 rg\n", draw(42, height - 52, 18, f"{label}    P{page:04d}"),
                 "0.76 0.15 0.02 rg\n" if target else "0.12 0.32 0.49 rg\n",
                 draw(42, height - 118, 42 if target else 24, title),
                 "0.04 0.14 0.23 rg\n",
                 draw(42, height - 168, 13, "The reader keeps a stable point while the page dimensions change."),
                 draw(42, height - 190, 13, "Select this line, then continue across the next page boundary."),
                 draw(42, height - 212, 13, "COMMONMARK"),
                 draw(42, 45, 12, f"END{page:04d}    size {width} x {height} pt")]
        if plate:
            parts.append("q 448 0 0 256 42 75 cm /Plate Do Q\n")
        if kind == "stress":
            for row in range(24):
                parts.append(draw(42, height - 240 - 18 * row, 10,
                                  f"Paragraph {row+1} in chapter {page}. "
                                  "Explore the history of philosophy, art, and the natural sciences."))
        if padded:
            # Short legal comments, distributed across pages. Increase file length,
            # not page complexity or decoded image memory.
            parts.append(("%" + "range" * 19 + "\n") * 91)
    data = "".join(parts).encode("ascii")
    return f"<< /Length {len(data)} >>\nstream\n".encode("ascii") + data + b"endstream"


def document(kind, count, label, padded=False, directory_first=False, volume=None):
    # v1.4 with a shallow page tree, classic cross-reference table, no metadata
    # timestamps or compression. Object 1 is the catalog and 2 the pages root.
    objects = [None, None, None, b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"]

    def add(body):
        objects.append(body.encode("ascii") if isinstance(body, str) else body)
        return len(objects) - 1

    def refs(ids):
        return " ".join(f"{n} 0 R" for n in ids)

    nodes, ids = [], []
    for first in range(1, count + 1, 24):
        node = add("")
        nodes.append(node)
        pages = []
        for n in range(first, min(first + 24, count + 1)):
            w, h, rotation = geometry(kind, n)
            picture = ""
            if volume is not None:
                # Defer the 448 KiB image until its PDF object is written.
                image_id = add(lambda page=n: calibration_plate(page))
                picture = f"/XObject << /Plate {image_id} 0 R >> "
            stream = add(content_stream(kind, label, n, w, h, padded, volume is not None))
            pages.append(add(f"<< /Type /Page /Parent {node} 0 R /MediaBox [0 0 {w} {h}] "
                             f"/Rotate {rotation} /Resources << /Font << /F1 3 0 R >> {picture}>> "
                             f"/Contents {stream} 0 R >>"))
        ids.extend(pages)
        objects[node] = (f"<< /Type /Pages /Parent 2 0 R /Count {len(pages)} "
                         f"/Kids [{refs(pages)}] >>").encode("ascii")
    objects[2] = f"<< /Type /Pages /Count {count} /Kids [{refs(nodes)}] >>".encode("ascii")
    outlines = ""
    if kind == "mixed":
        top = add("")
        jumps = [1, 899, 900, 901, count]
        for i, n in enumerate(jumps):
            prev = f"/Prev {top+i} 0 R " if i else ""
            following = f"/Next {top+i+2} 0 R " if i+1 < len(jumps) else ""
            add(f"<< /Title (Jump {n}) /Parent {top} 0 R {prev}{following}/Dest [{ids[n-1]} 0 R /Fit] >>")
        objects[top] = (f"<< /Type /Outlines /Count {len(jumps)} /First {top+1} 0 R "
                        f"/Last {top+len(jumps)} 0 R >>").encode("ascii")
        outlines = f" /Outlines {top} 0 R"
    objects[1] = f"<< /Type /Catalog /Pages 2 0 R{outlines} >>".encode("ascii")
    return serialize(objects, directory_first, volume)


def serialize(objects, directory_first=False, destination=None):
    data = destination if destination is not None else io.BytesIO()
    data.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0] * (len(objects) - 1)
    order = list(range(1, len(objects)))
    if directory_first:
        # Reorder only physical objects. IDs, content, geometry and total file
        # size stay identical. A scattered page tree can touch every chunk.
        order.sort(key=lambda n: callable(objects[n]) or b"\nstream\n" in objects[n])
    for n in order:
        body = objects[n]() if callable(objects[n]) else objects[n]
        offsets[n - 1] = data.tell()
        data.write(f"{n} 0 obj\n".encode("ascii") + body + b"\nendobj\n")
    start = data.tell()
    data.write(f"xref\n0 {len(objects)}\n0000000000 65535 f \n".encode("ascii"))
    for offset in offsets:
        data.write(f"{offset:010d} 00000 n \n".encode("ascii"))
    data.write(f"trailer\n<< /Size {len(objects)} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode("ascii"))
    if destination is None:
        return data.getvalue()


def calibration_plate(page):
    # 16 gray-scale steps and a page-specific raster line pattern. Actual
    # XObjects used on every page, not a single shared image or padding.
    steps = b"".join(bytes([level * 17]) * 56 for level in range(16))
    lines = [steps * 112, b"\xff" * (896 * 16)]
    ramp = bytes(range(256)) * 5
    for row in range(384):
        shift = (page * 7 + (row * (page + 1) // 17)) % 256
        lines.append(ramp[shift:shift+896])
    return stream(b"".join(lines), "/Type /XObject /Subtype /Image /Width 896 /Height 512 "
                  "/ColorSpace /DeviceGray /BitsPerComponent 8")


def stream(data, params=""):
    return (f"<< /Length {len(data)} {params} >>\nstream\n".encode("ascii")
            + data + b"\nendstream")


def high_resolution_scan(raw=False):
    # 35 megapixels, compressed row by row. Exercises actual Flate image decoding.
    width, height = 5000, 7000
    light = b"\xfa" * width
    dark = b"\xfa" * 300 + (b"\x24" * 34 + b"\xfa" * 10) * 100 + b"\xfa" * 300
    z = zlib.compressobj()
    rows = (dark if 250 < y < 6750 and y % 73 < 36 else light for y in range(height))
    # Identical decoded pixels. The raw variant exercises a contiguous stream
    # larger than both the protocol span limit and whole-file recovery limit.
    samples = b"".join(rows) if raw else b"".join(z.compress(row) for row in rows) + z.flush()
    params = (f"/Type /XObject /Subtype /Image /Width {width} /Height {height} "
              "/ColorSpace /DeviceGray /BitsPerComponent 8")
    if not raw:
        params += " /Filter /FlateDecode"
    return serialize([
        None,
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1000 1400] "
        b"/Resources << /XObject << /Scan 4 0 R >> >> /Contents 5 0 R >>",
        stream(samples, params),
        stream(b"q 1000 0 0 1400 0 0 cm /Scan Do Q"),
    ])


def chinese_columns(depth=64):
    # UniGB CMap + explicit Unicode for text extraction. Uses offline PDF.js assets.
    lines = [(48, 720, "中文第一栏"), (48, 690, "跨行"), (48, 660, "搜索"),
             (335, 720, "中文第二栏"), (335, 690, "独立校验")]
    chars = sorted({ord(ch) for _, _, line in lines for ch in line})
    mapping = "\n".join(f"<{ch:04X}> <{ch:04X}>" for ch in chars)
    unicode_map = f"""/CIDInit /ProcSet findresource begin
12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def /CMapType 2 def
1 begincodespacerange <0000> <FFFF> endcodespacerange
{len(chars)} beginbfchar
{mapping}
endbfchar endcmap CMapName currentdict /CMap defineresource pop end end"""
    content = "".join(f"BT /F 20 Tf {x} {y} Td <{line.encode('utf-16-be').hex()}> Tj ET\n"
                      for x, y, line in lines).encode("ascii")
    objects = [
        None,
        b"<< /Type /Catalog /Pages 2 0 R /Outlines 9 0 R >>",
        b"<< /Type /Pages /Count 2 /Kids [3 0 R 10 0 R] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
        b"/Resources << /Font << /F 4 0 R >> >> /Contents 8 0 R >>",
        b"<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H "
        b"/DescendantFonts [5 0 R] /ToUnicode 7 0 R >>",
        b"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light "
        b"/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> "
        b"/FontDescriptor 6 0 R /DW 1000 >>",
        b"<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 "
        b"/FontBBox [-25 -250 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 "
        b"/CapHeight 700 /StemV 80 >>",
        stream(unicode_map.encode("ascii")), stream(content),
        f"<< /Type /Outlines /Count {depth} /First 11 0 R /Last 11 0 R >>".encode("ascii"),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
        b"/Resources << /Font << /F 4 0 R >> >> /Contents 8 0 R >>",
    ]
    for i in range(depth):
        parent = 9 if i == 0 else 10 + i
        child = 12 + i
        remaining = depth - i - 1
        children = f"/Count {remaining} /First {child} 0 R /Last {child} 0 R" if remaining else ""
        dest = 3 if remaining else 10
        objects.append((f"<< /Title (Level {i+1}) /Parent {parent} 0 R {children} "
                        f"/Dest [{dest} 0 R /Fit] >>").encode("ascii"))
    return serialize(objects)


def generate(root, books, with_range, extra=False, stress=False, large_scan=False, volume=False):
    # Fail closed if the requested destination exists, including a symlink.
    root.mkdir(parents=True, exist_ok=False)
    files = []

    def write(path, data):
        dest = root / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        with dest.open("xb") as out:
            out.write(data)
        os.utime(dest, (MTIME, MTIME))

    def emit_bytes(path, count, label, data):
        write(path, data)
        files.append({"path": path, "pages": count, "label": label, "bytes": len(data),
                      "sha256": hashlib.sha256(data).hexdigest()})

    def emit(path, kind, count, label, padded=False):
        emit_bytes(path, count, label, document(kind, count, label, padded))

    emit("reader/short-12.pdf", "short", 12, "BOOKLET")
    emit("reader/mixed-1200.pdf", "mixed", 1200, "MIXEDBOOK")
    emit("reader/poster.pdf", "poster", 1, "POSTERGRID")
    if volume:
        name = "extra/plates-1200.pdf"
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as out:
            document("mixed", 1200, "PLATES", directory_first=True, volume=out)
        os.utime(path, (MTIME, MTIME))
        digest = hashlib.sha256()
        with path.open("rb") as source:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(block)
        files.append({"path": name, "pages": 1200, "label": "PLATES",
                      "bytes": path.stat().st_size, "sha256": digest.hexdigest()})
    if stress:
        emit("extra/background-12000.pdf", "stress", 12000, "BACKGROUND")
    if large_scan:
        emit_bytes("extra/raw-35mp.pdf", 1, "RAW", high_resolution_scan(raw=True))
    if extra:
        emit_bytes("extra/scan-35mp.pdf", 1, "SCAN", high_resolution_scan())
        emit_bytes("extra/columns.pdf", 2, "COLUMNS", chinese_columns())
        emit_bytes("extra/broken.pdf", 0, "BROKEN", b"%PDF-1.4\n% truncated\n")
    if with_range:
        emit("transport/range-1200.pdf", "mixed", 1200, "RANGEBOOK", padded=True)
        if extra:
            emit_bytes("transport/compact-1200.pdf", 1200, "RANGEBOOK",
                       document("mixed", 1200, "RANGEBOOK", padded=True, directory_first=True))
    if books:
        for key, total in (("a", books), ("b", 3)):
            for n in range(1, total + 1):
                emit(f"library-{key}/shelf-{1+(n-1)//100:02d}/book-{n:04d}.pdf", "library", 1,
                     f"LIB{key.upper()}{n:04d}")
    manifest = {"format": 1, "pdf_count": len(files), "library_a": books,
                "library_b": 3 if books else 0, "range_enabled": with_range,
                "mixed_target": {"page": 900, "query": "DEEPANCHOR", "matches": 1},
                "mixed_geometry": {str(n): dict(zip(("width_pt", "height_pt", "rotate"), geometry("mixed", n)))
                                   for n in (1, 3, 899, 900, 901, 902, 1200)},
                "files": files}
    write("manifest.json", (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("ascii"))
    print(f"Created {len(files)} PDFs and manifest.json in {root}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path, help="New output directory, must not exist")
    parser.add_argument("--books", type=int, default=0, choices=[0, 201, 2001],
                        help="Add N one-page books to library-a, plus three to library-b")
    parser.add_argument("--range", action="store_true", help="Add a >8 MiB transport-only fixture")
    parser.add_argument("--extra", action="store_true", help="Add a scan, a CJK book and a damaged PDF")
    parser.add_argument("--stress", action="store_true", help="Add a separate, dense 12,000-page indexing workload")
    parser.add_argument("--large-scan", action="store_true", help="Add the same 35 MP scan as uncompressed image data")
    parser.add_argument("--volume", action="store_true", help="Add a >512 MiB mixed book with 1,200 gray-scale plates")
    args = parser.parse_args()
    try:
        generate(args.out, args.books, args.range, args.extra, args.stress, args.large_scan, args.volume)
    except OSError as error:
        parser.exit(1, f"Cannot create fixtures: {error}. Use a fresh --out directory.\n")


if __name__ == "__main__":
    main()
