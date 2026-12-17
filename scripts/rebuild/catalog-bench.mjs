// Run already-built release binaries. No working copy, SQLite library or
// permanent PDF files are consumed. Each child creates its own v1 fixture.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";

const [before, after, output] = process.argv.slice(2);
assert(before && after && output,
  "node scripts/rebuild/catalog-bench.mjs <v1.2 test binary> <v1.3 test binary> <new output.json>");
const scratch = mkdtempSync(join(tmpdir(), "legere-catalog-"));
const marker = "LEGERE_SEARCH_BENCH ";
function run(version, profile = false) {
  console.log("Running", version, profile ? "profile" : "timed");
  const env = { ...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch };
  delete env.LEGERE_SEARCH_PROFILE;
  if (profile) env.LEGERE_SEARCH_PROFILE = "1";
  const test = spawnSync(resolve(version === "before" ? before : after),
    ["full_corpus_search", "--ignored", "--nocapture"], {
      env, encoding: "utf8", timeout: 1200_000,
    });
  if (test.error) throw test.error;
  const lines = test.stdout.split(/\r?\n/);
  const record = lines.find(line => line.startsWith(marker));
  assert(record, test.stderr + test.stdout.slice(-1200));
  const cases = JSON.parse(record.slice(marker.length));
  assert.equal(cases.length, 2);
  // v1.2 emits both measurements, then fails the same completeness assertion.
  assert.equal(test.status, version === "before" ? 101 : 0, test.stderr);
  for (const item of cases) {
    const pages = item.case === "dense" ? 100000 : 20000;
    assert.equal(item.count_documents, 200);
    assert.equal(item.count_pages, pages);
    assert.equal(item.page_us.length, 10);
    assert.equal(item.count_us.length, 10);
    assert.equal(item.serde_us.length, 10);
    if (version === "before") {
      assert.equal(item.reachable_documents, item.case === "dense" ? 13 : 50);
      assert.equal(item.document_order_exact, false);
      continue;
    }
    assert.equal(item.reachable_documents, 200);
    assert.equal(item.result_documents, 200);
    assert.equal(item.first_page_hits, 60);
    assert(item.per_book_counts_and_order_exact && item.document_order_exact);
    if (profile) {
      const samples = lines.filter(line => line.includes("candidates=" + pages + " ")).map(line =>
        Object.fromEntries([...line.matchAll(/(\w+)=(\d+)/g)].map(([, key, value]) => [key, Number(value)])));
      assert.equal(samples.length, 22);
      for (const [index, sample] of samples.entries()) {
        assert.equal(sample.raw_rows, index === 21 ? 0 : 60);
        assert.equal(sample.raw_bytes, sample.raw_rows * 1746);
        assert.equal(sample.documents, 200);
      }
      item.profile = samples;
    }
  }
  return { version, exit: test.status, cases };
}

function median(values) {
  const sorted = values.toSorted((a,b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
}

const started = new Date().toISOString();
const runs = ["before", "after", "after", "before"].map(version => run(version));
const profile = run("after", true);
const medians = [];
for (const name of ["common", "dense"]) {
  for (const version of ["before", "after"]) {
    const samples = runs.filter(run => run.version === version).map(run => run.cases.find(row => row.case === name));
    const item = { case: name, version };
    item.first_us = median(samples.map(s => s.first_us));
    for (const field of ["page_us", "count_us", "serde_us"]) {
      const timings = samples.flatMap(s => s[field]).toSorted((a,b) => a-b);
      item[field] = median(timings);
      if (field === "page_us") {
        item.page_n = timings.length;
        item.page_p95_us = timings[Math.ceil(0.95 * timings.length) - 1];
        item.page_max_us = timings.at(-1);
      }
    }
    if (version === "after") {
      const timings = profile.cases.find(row => row.case === name).profile.slice(1,11);
      for (const key of ["rank_us", "read_us", "dto_us"]) {
        item[key] = median(timings.map(t => t[key]));
      }
    }
    medians.push(item);
  }
}
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const report = {
  started, finished: new Date().toISOString(),
  platform: [platform(), release(), arch()].join(" "),
  cpu: cpus()[0]?.model, logicalProcessors: cpus().length, physicalMemoryBytes: totalmem(),
  profile: "cargo test --release --test search_benchmark",
  beforeCommit: "61a5c147f0ed29c496c5cc5bc9ddb8763965c2a9",
  testSHA256: sha256(readFileSync(new URL("../../src-tauri/tests/search_benchmark.rs", import.meta.url))),
  binarySHA256: { before: sha256(readFileSync(before)), after: sha256(readFileSync(after)) },
  corpus: { books: 200, pagesPerBook: 500, bytesPerPage: 1746, documentLimit: 20, hitsPerDocument: 3 },
  medians, runs, separateAfterProfile: profile,
};
rmdirSync(scratch);
writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
console.table(medians);
