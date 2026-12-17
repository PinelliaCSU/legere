// Differential test. Both engines get the same Legere callbacks and fixtures.
// Usage: node scripts/rebuild/index-compare.mjs FRESH_GENERATED_FIXTURES [--offline]
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const [fixtures, ...options] = process.argv.slice(2);
assert.ok(fixtures && options.every(f => f === "--offline"));
const work = join(root, ".tmp", "rebuild");
mkdirSync(work, { recursive: true });
const out = mkdtempSync(join(work, "index-compare-"));
const src = join(out, "src");
mkdirSync(src);
const app = join(root, "src-tauri");
copyFileSync(join(app, "Cargo.lock"), join(out, "Cargo.lock"));
copyFileSync(join(app, "src/error.rs"), join(src, "error.rs"));
copyFileSync(join(app, "src/index/segment.rs"), join(src, "segment.rs"));
copyFileSync(join(app, "src/index/pdf_input.rs"), join(src, "pdf_input.rs"));
copyFileSync(join(root, "scripts/rebuild/index-compare.rs"), join(src, "main.rs"));
const current = readFileSync(join(app, "src/index/extract.rs"), "utf8");
writeFileSync(join(src, "current.rs"), current);
// Only the trusted generated inputs above run through 0.36. That release
// predates strict content decoding and the per-page decompression bound.
// Freeze the shared callback as it was when this differential test was
// introduced. New APIs in the production extractor must not change the
// control or force us to strip validation from the code being tested.
const reference = "f094f0ef190482f77973cf6935f91f5d4b14e57b";
const control = execFileSync("git", ["-C", root, "show", reference + ":src-tauri/src/index/extract.rs"],
  { encoding: "utf8", windowsHide: true });
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
assert.equal(sha(control), "89c4296d91f0020d29f519ac90a3f4b40fdaad9b9f66f7246a6cd30f81d6aee4");
const legacy = control.replace("use lopdf::{", "use lopdf_old as lopdf;\nuse lopdf::{")
  .replace("lopdf::DEFAULT_MAX_DECOMPRESSED_SIZE", "(256usize * 1024 * 1024)")
  .replace("return append_flate(&source.content, bytes, remaining);", "bytes.extend(source.decompressed_content()?); return Ok(());")
  .replace("decompressed_content_with_limit(remaining)", "decompressed_content()")
  .replace("Content::decode_strict(content)", "Content::decode(content)");
assert.notEqual(legacy, control);
assert.ok(!legacy.includes("return append_flate("));
writeFileSync(join(src, "legacy.rs"), legacy);
writeFileSync(join(out, "Cargo.toml"), [
  "[package]",
  'name = "index-equivalence"',
  'version = "0.1.0"',
  'edition = "2021"',
  "[dependencies]",
  'sha2 = "0.10.9"',
  'flate2 = "1.1"',
  'memchr = "2"',
  'serde = { version="1", features=["derive"] }',
  'serde_json = "1"',
  'thiserror = "2"',
  'tracing = "0.1"',
  'jieba-rs = "0.11.0"',
  'lopdf = { version = "=0.48.0", default-features = false }',
  'lopdf_old = { package="lopdf", version = "=0.36.0", default-features = false, features = ["chrono", "jiff", "time"] }',
].join("\n") + "\n");

const result = spawnSync("cargo", [
  "run", "--quiet", "--release", ...options,
  "--manifest-path", join(out, "Cargo.toml"), "--", root, resolve(fixtures),
], {
  cwd: root, windowsHide: true, encoding: "utf8", timeout: 900_000, maxBuffer: 8 << 20,
  env: { ...process.env, TEMP: out, TMP: out, TMPDIR: out,
    CARGO_TARGET_DIR: join(work, "index-engine-target") },
});
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(result.stderr);
const records = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
const report = {
  reference, legacySha256: sha(legacy), extractorSha256: sha(current),
  inputSha256: sha(readFileSync(join(src, "pdf_input.rs"))),
  before: "lopdf 0.36.0, no rayon", after: "lopdf 0.48.0, no rayon",
  build: "release", algorithm: "SHA-256 of metadata and of ordered, length-prefixed raw and segmented pages",
  records,
};
const json = JSON.stringify(report, null, 2) + "\n";
writeFileSync(join(out, "engine-comparison.json"), json);
process.stdout.write(json);
assert.ok(records.length >= 27);
function expectedPage(text) {
  const header = Buffer.alloc(16);
  header.writeBigUInt64BE(1n);
  header.writeBigUInt64BE(BigInt(Buffer.byteLength(text)), 8);
  return createHash("sha256").update(header).update(text).digest("hex");
}
for (const r of records) {
  if (r.fixture === "linearized.pdf") {
    // Several xref offsets in the committed fixture are duplicates. The older
    // parser rejected the file. Check the actual text defined by the generator.
    assert.equal(r.sha256, "da43ebb559000da84e1f2d60821a525720726bd1b1a2ac9653cd675b770e154c");
    assert.deepEqual(r.legacyResult, { error: "E_PDF_CORRUPT", pages: 0 });
    assert.equal(r.result.pages, 1);
    assert.equal(r.result.indexed, 1);
    assert.equal(r.result.text, expectedPage("\nLinearized PDF\n"));
    assert.equal(r.result.segmented, expectedPage("linearized pdf"));
  } else {
    assert.ok(r.equal, "Unexpected extraction difference for " + r.fixture);
  }
}
