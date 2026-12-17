// Node 24+, no npm install. Run with one or two trusted Legere checkouts:
// node search-probe.mjs ./baseline ./candidate [--pages=1500] [--rounds=5]
// This runs the repository's own scanFromOrigin and cache. PDF.js decoding,
// page rendering and IPC are outside the measurement. A read is one call to
// the scanner's text provider, not necessarily a new PDF.js extraction.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const roots = [];
const options = { pages: 1500, rounds: 5 };
for (const arg of process.argv.slice(2)) {
  if (!arg.startsWith('--')) {
    roots.push(resolve(arg));
    continue;
  }
  const match = /^--(pages|rounds)=([1-9]\d*)$/.exec(arg);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw Error('Invalid option: ' + arg);
  options[match[1]] = Number(match[2]);
}
if (roots.length < 1 || roots.length > 2) {
  console.error('Usage: node search-probe.mjs <repo> [other-repo] [--pages=1500] [--rounds=5]');
  process.exit(2);
}

// Resolve Legere's extensionless imports without Vite. Transform mode handles
// TypeScript constructor parameter properties used by BoundedLru.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      const file = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(file)) return { url: file.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return next(url, context);
    const source = stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), {
      mode: 'transform', sourceUrl: url,
    });
    return { format: 'module', source, shortCircuit: true };
  },
});
const candidates = [];
for (const root of roots) {
  const entry = resolve(root, 'src/reader/search/doc-search.ts');
  const api = await import(pathToFileURL(entry).href);
  candidates.push({ root, api, samples: [], sourceSHA256: createHash('sha256').update(readFileSync(entry)).digest('hex') });
}
hooks.deregister();

const origin = { pageNo: 1, topY: Infinity };
const neverCancel = () => false;
const body = '黑格尔导论与精神现象学的文本理解'.repeat(220).slice(0, 3000);
const queries = ['未命中甲', '未命中乙'];

async function checkSemantics({ scanFromOrigin, createSearchTextCache }) {
  const raw = ['😀中文\n术语', 'ＡＢＣ 中文  \r\n 术语', 'inter-\nnational inter\u00adnational', 'two \n words'];
  const cache = createSearchTextCache();
  const snapshot = [];
  // Rotate the scan from page two. Check exact UTF-16 source ranges and order,
  // including hits that require reading the original text again for snippets.
  for (const [query, expected] of [
    ['中文术语', [[2, ['中文  \r\n 术语']], [1, ['中文\n术语']]]],
    ['international', [[3, ['inter-\nnational', 'inter\u00adnational']]]],
    ['abc', [[2, ['ＡＢＣ']]]],
    ['two words', [[4, ['two \n words']]]],
    ['中文术语', [[2, ['中文  \r\n 术语']], [1, ['中文\n术语']]]],
  ]) {
    const results = [];
    const read = async n => ({ text: raw[n - 1], items: [{ str: raw[n - 1], y: 10 }], itemStarts: [0] });
    for await (const hit of scanFromOrigin(raw.length, { pageNo: 2, topY: Infinity }, query, read, neverCancel, cache)) {
      const { pageNo, ranges } = hit.page;
      results.push([pageNo, ranges.map(([a, b]) => raw[pageNo - 1].slice(a, b))]);
      snapshot.push(hit);
    }
    assert.deepEqual(results, expected, 'Mismatched ranges for ' + query);
  }
  return snapshot;
}

async function run({ scanFromOrigin, createSearchTextCache }) {
  const cache = createSearchTextCache();
  const scans = [];
  for (const query of queries) {
    let reads = 0;
    const read = async () => {
      reads++;
      return { text: body, items: [], itemStarts: [] };
    };
    const start = performance.now();
    for await (const _ of scanFromOrigin(options.pages, origin, query, read, neverCancel, cache)) {
      assert.fail('Unexpected hit for ' + query);
    }
    const elapsedMs = performance.now() - start;
    assert.ok(cache.used <= cache.budgetBytes, 'Normalized cache over budget');
    scans.push({ reads, elapsedMs, retainedPages: cache.size, estimatedBytes: cache.used });
  }
  assert.equal(scans[0].reads, options.pages, 'The initial scan must visit every page');
  return scans;
}

let reference;
for (const { api } of candidates) {
  const actual = await checkSemantics(api);
  reference ??= actual;
  assert.deepEqual(actual, reference, 'Scanners disagree on page order, UTF-16 offsets or snippets');
}
for (let round = 0; round < options.rounds; round++) {
  const order = round % 2 ? [...candidates].reverse() : candidates;
  for (const c of order) c.samples.push(await run(c.api));
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
console.log(JSON.stringify({
  node: process.version,
  ...options,
  charsPerPage: body.length,
  queries,
  correctness: 'passed',
  scope: 'synthetic in-memory text provider, no PDF.js, IPC or UI',
  results: candidates.map(({ root, samples, sourceSHA256 }) => ({
    role: root === roots.at(-1) ? "candidate" : "baseline",
    sourceSHA256,
    scans: queries.map((query, i) => {
      const rows = samples.map(sample => sample[i]);
      const { reads, retainedPages, estimatedBytes } = rows[0];
      assert.ok(rows.every(r => r.reads === reads), 'Inconsistent provider read count');
      return { query, reads, retainedPages, estimatedBytes,
        medianMs: Number(median(rows.map(r => r.elapsedMs)).toFixed(2)),
        timingsMs: rows.map(r => Number(r.elapsedMs.toFixed(2))) };
    }),
  })),
}, null, 2));
