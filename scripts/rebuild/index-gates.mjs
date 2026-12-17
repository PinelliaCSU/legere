// Node 24, git, tar and the locked Rust toolchain. No app startup or personal data.
// Usage: node scripts/rebuild/index-gates.mjs [--offline] [--release] [--config=file.toml]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { arch, cpus, platform } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const base = "61a5c147f0ed29c496c5cc5bc9ddb8763965c2a9";
const flags = [];
const config = [];
for (const arg of process.argv.slice(2)) {
  if (["--release", "--offline"].includes(arg)) flags.push(arg);
  else if (arg.startsWith("--config=")) config.push("--config", resolve(arg.slice(9)));
  else throw new Error("Unknown option " + arg);
}
const work = join(root, ".tmp", "rebuild");
mkdirSync(work, { recursive: true });
const dir = mkdtempSync(join(work, "index-gates-"));
const env = {
  ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir,
  CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || join(root, "src-tauri", "target"),
};
function run(command, args, { expect = 0, timeout = 900_000 } = {}) {
  const r = spawnSync(command, args, {
    env, cwd: root, windowsHide: true, encoding: "utf8", maxBuffer: 128 << 20, timeout,
  });
  if (r.error) throw r.error;
  if (r.status !== expect) {
    throw new Error(command + " returned " + r.status + "\n" + r.stderr + "\n" + r.stdout.slice(-4096));
  }
  return r.stdout;
}
const src = join(dir, "src-tauri", "src");
const tar = join(dir, "old.tar");
run("git", ["archive", "--format=tar", "--output=" + tar, base, "src-tauri"]);
run("tar", ["-xf", tar, "-C", dir]);
const test = join(root, "src-tauri", "src", "jobs", "gates.rs");
copyFileSync(test, join(src, "jobs", "gates.rs"));
function replace(file, before, after) {
  const path = join(src, file);
  const text = readFileSync(path, "utf8");
  assert.equal(text.split(before).length, 2, "expected one injection point in " + file);
  writeFileSync(path, text.replace(before, () => after));
}
// Only inject the two synchronization hooks and adapt the original command/worker
// entry points for a test without a Tauri window. The v1.2 state, extraction,
// transactions, search, FTS and progress logic are left intact.
replace("index/extract.rs", "let doc = Document::load(path)", '#[cfg(test)] crate::jobs::gates::reach("extract"); let doc = Document::load(path)');
replace("index/writer.rs", "tx.commit()", '#[cfg(test)] crate::jobs::gates::reach("batch"); tx.commit()');
function append(file, text) {
  const path = join(src, file);
  writeFileSync(path, readFileSync(path, "utf8") + "\n" + text + "\n");
}
append("jobs/mod.rs", [
  "#[cfg(test)] pub(crate) mod gates;",
  "#[cfg(test)] fn run_one(state:&AppState, document_id:i64)->Result<IndexOutcome, ApiError> {",
  "  state.with_db(|db| {let path=abs_path_of(db,document_id)?;",
  "    index_document(db,document_id,std::path::Path::new(&path)) })",
  "}",
].join("\n"));
append("commands/library.rs", [
  "#[cfg(test)] pub(crate) fn document_source(db:&crate::db::Db,id:i64)->Result<DocumentSourceDto,ApiError> {",
  "  let (abs_path,page_count,file_name,mtime_ms)=db.with_read(|c|SqlRepos.abs_path_of(c,id))?;",
  '  if !Path::new(&abs_path).exists() {return Err(ApiError::new(ApiErrorCode::NotFound,"missing",false));}',
  "  Ok(DocumentSourceDto {url: document_url_for(id,mtime_ms), page_count, file_name})",
  "}",
].join("\n"));
append("commands/misc.rs", [
  "#[cfg(test)] pub(crate) fn save_progress(db:&crate::db::Db,progress:&ProgressDto)->Result<(),ApiError> {",
  "  db.with_write(|c| {",
  '    let exists:i64=c.query_row("SELECT COUNT(*) FROM documents WHERE id=?1 AND deleted_at IS NULL",[progress.document_id],|r|r.get(0))',
  '      .map_err(|e|crate::db::db_err("progress",e))?;',
  '    if exists==0 {return Err(ApiError::new(ApiErrorCode::NotFound,"missing",false));}',
  "    SqlRepos.upsert(c,progress) })",
  "}",
].join("\n"));

const executables = {};
for (const [version, project] of [["A", dir], ["B", root]]) {
  const output = run("cargo", [
    ...config, "test", "--locked", "--lib", "--no-run", "--message-format=json",
    "--manifest-path", join(project, "src-tauri", "Cargo.toml"), ...flags,
  ]);
  const artifacts = output.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const binary = artifacts.find(a => a.target?.name === "legere_lib" && a.executable)?.executable;
  assert.ok(binary, "Missing test executable");
  executables[version] = join(dir, version + (platform() === "win32" ? ".exe" : ""));
  copyFileSync(binary, executables[version]);
}

const records = [];
for (const version of "ABBA".repeat(3)) {
  const stdout = run(executables[version], ["jobs::gates::", "--nocapture", "--test-threads=1"],
    { expect: version === "A" ? 101 : 0, timeout: 40_000 });
  const samples = [...stdout.matchAll(/LEGERE_GATE (\{[^\r\n]+\})/g)].map(m => JSON.parse(m[1]));
  assert.deepEqual(samples.map(s => s.stage), ["extract", "batch"]);
  for (const sample of samples) {
    const expected = version === "A" ? [] : sample.stage === "extract"
      ? ["progress", "save", "search", "url"] : ["progress", "search", "url"];
    assert.deepEqual(sample.before.map(r => r[0]), expected);
    assert.ok(sample.before.every(r => r[2]));
    assert.deepEqual([...sample.before, ...sample.after].map(r => r[0]).sort(), ["progress", "save", "search", "url"]);
  }
  records.push({ version, samples });
}
const result = {
  description: "Windows Rust worker and WAL, one process per sample, Jieba warmed, tuples [request, elapsed_us, validAtGate]. After-release times include the artificial 2000ms hold.",
  platform: platform(), arch: arch(), cpu: cpus()[0]?.model,
  rust: run("rustc", ["--version"]).trim(),
  build: flags.includes("--release") ? "release" : "debug",
  A: base, B: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
  sampleSHA256: createHash("sha256").update(readFileSync(join(root, "src-tauri/assets/sample.pdf"))).digest("hex"),
  records,
};
const json = JSON.stringify(result, null, 2) + "\n";
writeFileSync(join(dir, "measurements.json"), json);
process.stdout.write(json);
