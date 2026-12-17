// Node 24+. Run from the project root with two trusted checkouts:
// node scripts/rebuild/hyphen-probe.mjs .tmp/rebuild/browser-snapshot-17 .
// Compare the actual search modules on identical UTF-16 input in ABBA order.
// Provider calls here are in-memory, independent of PDF.js, WebView and IPC.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const roots = process.argv.slice(2)
assert.equal(roots.length, 2, 'Pass baseline and candidate Legere directories')
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.')) return next(specifier + '.ts', context)
    return next(specifier, context)
  },
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return next(url, context)
    const source = stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' })
    return { format: 'module', shortCircuit: true, source }
  },
})
const hash = value => createHash('sha256').update(value).digest('hex')
const sourceHashes = []
const [A, B] = await Promise.all(roots.map(root => {
  const path = resolve(root, 'src/reader/search/doc-search.ts')
  sourceHashes.push(hash(readFileSync(path)))
  return import(pathToFileURL(path).href)
}))
hooks.deregister()

const soft = '\u00ad'
let comparisons = 0
function compare(text, query) {
  const context = JSON.stringify([text, query])
  assert.deepEqual(B.findInPage(text, query), A.findInPage(text, query), context)
  comparisons++
}
function* words(alphabet, length, word = '') {
  if (word) yield word
  if (length) for (const c of alphabet) yield* words(alphabet, length - 1, word + c)
}
const queries = [...words('a-‐', 4)]
for (const text of words('a-‐' + soft, 4)) {
  for (const query of queries) compare(text, query)
}
let seed = 1703
const pick = choices => choices[(seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) % choices.length]
const unicode = ['\r\n', '\n  ', '  ', 'a', 'a-\nb', 'A‐\r\nB', 'Ａ', '－', 'İ', 'Σ', '汉', 'あ', '가',
  '𐐀', '😀', '𠀀', '\ud800', '\udc00', '-', '‐', soft, soft + soft, 'a' + soft + 'b']
const corpus = []
for (let i = 0; i < 3000; i++) {
  const run = n => Array.from({ length: n }, () => pick(unicode)).join('')
  const part = run(4)
  const text = run(8) + part + run(8)
  assert.equal(B.normalizeForKey(text), A.normalizeForKey(text))
  compare(text, part)
  compare(text, part.replaceAll(soft, pick('-‐')))
  corpus.push(text)
}
for (const length of [31, 32, 33, 63, 64, 65, 127, 128, 129, 512, 1024]) {
  for (let i = 0; i < 50; i++) {
    const query = Array.from({ length }, () => pick(i % 3 ? 'aab-‐' : '-‐')).join('')
    const hit = query.replace(/[-‐]/g, c => pick([soft, c, soft]))
    compare(soft + hit + soft + hit + query, query)
  }
}

async function scan(api, texts, cache, limit) {
  let reads = 0
  const read = async n => {
    reads++
    return { text: texts[n - 1], itemStarts: [0], items: [{ y: 50 }] }
  }
  const hits = []
  const start = performance.now()
  for await (const hit of api.scanFromOrigin(texts.length, { pageNo: 901, topY: 40 },
    'ab', read, () => false, cache, limit)) hits.push(hit)
  const ms = performance.now() - start
  assert.ok(cache.used <= cache.budgetBytes)
  return { reads, hits, ms, bytes: cache.used, retained: cache.size }
}
const reference = await scan(A, corpus, A.createSearchTextCache())
const current = await scan(B, corpus, B.createSearchTextCache())
// v17 sliced at an exact UTF-16 offset, sometimes splitting a surrogate
// pair. Independently enumerate allowed boundaries by iterating code points.
// Check both complete snippets against their specifications. Only the display
// endpoints may move. Interior unpaired surrogates in this corpus are data.
let repaired = 0
const expectedHits = reference.hits.map(hit => {
  const text = corpus[hit.page.pageNo - 1]
  const [start, end] = hit.page.ranges[0]
  const left = Math.max(0, start - 18)
  const right = Math.min(text.length, end + 18)
  const render = (a, b) => (a ? '…' : '') + text.substring(a, b).replace(/[\r\n]+/g, ' ') +
    (b < text.length ? '…' : '')
  assert.equal(hit.page.snippet, render(left, right))
  let index = 0, from = 0, to = 0
  for (const char of text) {
    index += char.length
    if (index <= left) from = index
    if (index >= right) { to = index; break }
  }
  assert.ok(left - from <= 1 && to >= right && to - right <= 1)
  const snippet = render(from, to)
  if (left !== from || right !== to) {
    assert.notEqual(hit.page.snippet, snippet)
    repaired++
  } else assert.equal(hit.page.snippet, snippet)
  return { ...hit, page: { ...hit.page, snippet } }
})
assert.ok(repaired > 0)
assert.deepEqual(current.hits, expectedHits)
assert.equal(current.bytes, reference.bytes)
assert.equal(current.retained, reference.retained)

const sequence = 'ABBA'.repeat(3)
const round = ms => Number(ms.toFixed(4))
function summary(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const half = sorted.length / 2
  return { medianMs: round((sorted[half - 1] + sorted[half]) / 2), timingsMs: samples.map(round) }
}
const runs = []
const prefix = 'a'.repeat(1024)
for (const [name, text, query, iterations] of [
  ['repeated-prefix', 'a'.repeat(65536) + soft + 'a'.repeat(512) + 'b', prefix + 'b', 1],
  ['typed-hyphen', 'a'.repeat(65536) + soft + 'b', prefix + '-b', 1],
  ['typed-overlaps', ('a'.repeat(63) + soft).repeat(1024), prefix + '‐b', 1],
  ['typed-overlaps-hit', ('a'.repeat(63) + soft).repeat(1024) + 'b', prefix + '‐b', 1],
  ['typed-dash-mismatch', ('a'.repeat(63) + soft).repeat(1024), prefix + '‐-a', 1],
  ['overlapping-miss', ('a'.repeat(63) + soft).repeat(1024), prefix + 'z', 1],
  ['wrapped', 'The original inter-\nnational text and 中文\n术语.\n'.repeat(1800), 'international', 1],
  ['ordinary', '读书与语言哲学'.repeat(430), '未命中', 2500],
  ['ordinary-ascii', 'Legere-A1.'.repeat(301), 'Missing', 2500],
]) {
  const expected = A.findInPage(text, query)
  assert.deepEqual(B.findInPage(text, query), expected)
  const samples = { A: [], B: [] }
  for (const variant of sequence) {
    const api = variant === 'A' ? A : B
    let result
    const start = performance.now()
    for (let i = 0; i < iterations; i++) result = api.findInPage(text, query)
    samples[variant].push(performance.now() - start)
    assert.deepEqual(result, expected)
  }
  runs.push({ name, pageUnits: text.length, queryUnits: query.length, iterations, hits: expected.length,
    rangesSHA256: hash(JSON.stringify(expected)), baseline: summary(samples.A), candidate: summary(samples.B) })
}

const frequent = Array.from({ length: 12000 }, (_, i) => 'Page ' + i + ' a' + soft + 'b ab a-\nb')
const snippets = []
for (const api of [A, B]) {
  const cache = api.createSearchTextCache()
  const full = await scan(api, frequent, cache)
  const warm = await scan(api, frequent, cache, 60)
  assert.equal(full.hits.length, frequent.length)
  assert.equal(full.reads, frequent.length)
  assert.equal(warm.reads, api === A ? frequent.length : 60)
  assert.equal(warm.bytes, full.bytes)
  assert.equal(warm.retained, frequent.length)
  assert.ok(warm.hits.every(hit => hit.page.ranges.length === 3))
  assert.deepEqual(warm.hits, full.hits.map((hit, i) => api === A || i < 60 ? hit
    : { ...hit, page: { ...hit.page, snippet: '' } }))
  snippets.push({ pages: full.hits.length, hits: full.hits.reduce((n, h) => n + h.page.ranges.length, 0),
    coldReads: full.reads, warmReads: warm.reads, bytes: warm.bytes, fullSHA256: hash(JSON.stringify(full.hits)) })
}
assert.equal(snippets[0].fullSHA256, snippets[1].fullSHA256)
assert.equal(snippets[0].bytes, snippets[1].bytes)
console.log(JSON.stringify({ node: process.version, scope: 'in-memory search only', sourceHashes, comparisons,
  corpus: { pages: corpus.length, bytes: current.bytes, hitPages: current.hits.length, repaired,
    oldSHA256: hash(JSON.stringify(reference.hits)), expectedSHA256: hash(JSON.stringify(expectedHits)),
    hitsSHA256: hash(JSON.stringify(current.hits)) },
  sequence, runs, snippets }, null, 2))
