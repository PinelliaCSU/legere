// Rebuild the exact control from Git and exercise both versions on fresh,
// generated files. The destination must not exist. Nothing is restored in place.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const [destination, ...options] = process.argv.slice(2);
if (!destination || options.some(arg => arg !== "--offline")) {
  throw new Error("node scripts/rebuild/catalog-replay.mjs <new-output-directory> [--offline]");
}
const dir = resolve(destination);
mkdirSync(dirname(dir), { recursive: true });
mkdirSync(dir);
const commit = "61a5c147f0ed29c496c5cc5bc9ddb8763965c2a9";
const archive = join(dir, "control.tar");
const before = join(dir, "v12");
const temp = join(dir, "temp");
mkdirSync(before);
mkdirSync(temp);
const env = { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp };
delete env.LEGERE_IMPORT_PROFILE;
delete env.LEGERE_SEARCH_PROFILE;
function run(command, args, status = 0) {
  const result = spawnSync(command, args, {
    cwd: root, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, status, result.stderr.slice(-3000) + result.stdout.slice(-2000));
  return result.stdout;
}

run("git", ["archive", "--format=tar", "--output", archive, commit, "src-tauri"]);
run("tar", ["-xf", archive, "-C", before]);
mkdirSync(join(before, "scripts/rebuild"), { recursive: true });
mkdirSync(join(before, "src-tauri/tests"), { recursive: true });
copyFileSync(join(root, "src-tauri/tests/search_benchmark.rs"), join(before, "src-tauri/tests/search_benchmark.rs"));
copyFileSync(join(here, "import-v12.rs"), join(before, "src-tauri/tests/import_v12.rs"));
copyFileSync(join(here, "make-fixtures.py"), join(before, "scripts/rebuild/make-fixtures.py"));

function build(base, name) {
  const args = name === "legere_lib" ? ["--lib"] : ["--test", name];
  console.log("Compiling", base === before ? "v1.2" : "current", name);
  const target = process.env.CARGO_TARGET_DIR ?? join(dir, "target");
  const lines = run("cargo", [
    "test", "--release", "--locked", ...options, "--manifest-path", join(base, "src-tauri/Cargo.toml"),
    "--target-dir", target, "--message-format=json-render-diagnostics", "--no-run", ...args,
  ]).split(/\r?\n/);
  const artifact = lines.filter(line => line.startsWith("{")).map(line => JSON.parse(line)).find(
    entry => entry.reason === "compiler-artifact" && entry.executable && entry.target.name === name && entry.profile.test);
  assert(artifact, "Missing cargo test binary for " + name);
  return artifact.executable;
}

const oldSearch = build(before, "search_benchmark");
const oldImport = build(before, "import_v12");
const newSearch = build(root, "search_benchmark");
const newImport = build(root, "legere_lib");
console.log("Benchmarking search");
console.log(run(process.execPath, [
  join(here, "catalog-bench.mjs"), oldSearch, newSearch, join(dir, "catalog-results.json"),
]));

function records(log, marker) {
  return log.split(/\r?\n/).filter(line => line.includes(marker))
    .map(line => JSON.parse(line.slice(line.indexOf(marker) + marker.length)));
}
function exercise(binary, control) {
  const args = control ? ["full_import_control"] : ["library::import_tests::", "library::tests::catalog_100k"];
  const output = run(binary, [...args, "--ignored", "--nocapture", "--test-threads=1"], control ? 101 : 0);
  const imports = records(output, "LEGERE_IMPORT_BENCH ").sort((a,b) => a.books_a-b.books_a);
  assert.deepEqual(imports.map(row => row.books_a), [201, 2001]);
  for (const row of imports) {
    assert.equal(row.books_b, 3);
    if (control) {
      assert(row.queue_a <= 200 && row.commonmark < row.books_a + row.books_b);
    } else {
      assert.equal(row.queue_a, row.books_a);
      assert.equal(row.commonmark, row.books_a + row.books_b);
      assert.equal(row.listed_a, row.books_a);
      assert(row.opened && row.resume && row.remaining === 3);
    }
  }
  return { imports, largeCatalog: records(output, "LEGERE_CATALOG_BENCH ")[0] };
}
console.log("Verifying v1.2 and v1.3 imports");
const control = exercise(oldImport, true);
const current = exercise(newImport, false);
assert.equal(current.largeCatalog.books, 100000);
writeFileSync(join(dir, "catalog-import.json"), JSON.stringify({
  beforeCommit: commit, control, current,
}, null, 2) + "\n", { flag: "wx" });
console.table([...control.imports, ...current.imports]);
console.log("Finished. The output directory also contains the isolated control source and build artifacts.");
