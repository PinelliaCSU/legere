// Run from the repository root. Arguments may be summary JSON, raw diag-turn-*.json
// and/or the plates PDF in any order. Pass --json for the per-page evidence too.
import assert from 'node:assert/strict'
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { basename } from 'node:path'
import { evidence } from './v13-archive.mjs'

const args = process.argv.slice(2)
const pdf = args.find(a => /\.pdf$/i.test(a)) ?? '.tmp/rebuild/volume-v/extra/plates-1200.pdf'
const reports = args.filter(a => a !== pdf && a !== '--json')
if (!reports.length) reports.push(evidence('results','windows-plate-profile.json'))
const fd = openSync(pdf, 'r')
const size = fstatSync(fd).size
assert.equal(size,551608801,'Use the 1,200-page test book from make-fixtures.py --volume')
const fixtureHash = '04bc79e65dd2255eba2baef6f6d5b8ef1ceac6470e8abcf502941f743b5a954d'
function read(offset, length) {
  const data = Buffer.alloc(length)
  assert.equal(readSync(fd, data, 0, length, offset), length)
  return data.toString('latin1')
}

// Specific to make-fixtures.py's directory-first PDF 1.4. Follow the page tree
// and /Plate references; never estimate page numbers from an average byte stride.
function readIndex() {
  const start = Number(read(size - 1024, 1024).match(/startxref\s+(\d+)\s+%%EOF\s*$/)?.[1])
  assert(Number.isSafeInteger(start) && start > 0 && size - start < 1024 * 1024)
  const lines = read(start, size - start).split(/\r?\n/)
  assert.equal(lines[0], 'xref')
  const count = Number(lines[1].match(/^0 (\d+)$/)?.[1])
  assert.equal(lines[count + 2], 'trailer')
  const offsets = lines.slice(2, count + 2).map(line => Number(line.slice(0, 10)))
  const directory = read(0, Math.min(start, 512 * 1024))
  function object(id) {
    const pos = offsets[id], end = directory.indexOf('\nendobj', pos)
    assert(end > pos && directory.startsWith(id + ' 0 obj\n', pos), 'Expected directory object ' + id)
    return directory.slice(pos, end)
  }
  const root = Number(lines[count + 3].match(/\/Root (\d+) 0 R/)[1])
  const pages = []
  const seen = new Set()
  function walk(id) {
    assert(!seen.has(id) && seen.size < count)
    seen.add(id)
    const obj = object(id)
    const kids = obj.match(/\/Kids\s*\[([^\]]+)\]/)
    if (kids) {
      for (const ref of kids[1].matchAll(/(\d+) 0 R/g)) walk(Number(ref[1]))
    } else {
      const image = Number(obj.match(/\/Plate (\d+) 0 R/)[1])
      pages.push({ page: pages.length + 1, image, offset: offsets[image] })
    }
  }
  walk(Number(object(root).match(/\/Pages (\d+) 0 R/)[1]))
  assert.equal(pages.length, 1200)
  assert.equal(new Set(pages.map(p => p.offset)).size, pages.length)
  return pages.sort((a, b) => a.offset - b.offset)
}

function matchImage(index, begin, end) {
  const entry = index.findLast(p => p.offset <= begin)
  assert(entry, 'Range precedes image objects')
  if (!entry.body) {
    const header = read(entry.offset, 256)
    assert(header.startsWith(entry.image + ' 0 obj\n') && header.includes('/Subtype /Image'))
    const length = Number(header.match(/\/Length (\d+)/)[1])
    const start = header.indexOf('\nstream\n')
    assert(start > 0 && length === 896 * 512)
    entry.body = entry.offset + start + 8
    entry.end = entry.body + length
  }
  assert(begin >= entry.body && end <= entry.end, 'Not a single image payload: ' + [begin, end])
  return entry.page
}

function records(file) {
  const data = JSON.parse(readFileSync(file, 'utf8'))
  if (data.records) return data.records
  if (data.tiles && data.ranges) return [data]
  const variant = basename(file).match(/^diag-turn-(.+?)-plates-/i)?.[1] ?? data.variant ?? basename(file)
  const { profile, turns, environment } = data
  assert(profile && turns && data.sample.endsWith('plates-1200.pdf'), file)
  assert.equal(data.sourceBytes, size)
  return [{ variant, hash:data.hash, layout: 'plates', mode: turns.mode, turns, environment,
    tiles: profile.rows.map((r, i) => {
      assert.equal(r.page, turns.start + i + 1)
      return r.tiles
    }),
    ranges: profile.ranges.map(r => [r.page, r.start, r.end, r.headersMs]) }]
}

function analyze(index, r) {
  assert.equal(r.hash,fixtureHash)
  const { start, final, steps, stride } = r.turns
  assert.deepEqual([start, final, steps, stride, r.tiles.length], [900, 1000, 100, 1, 100])
  const map = new Map()
  function at(page) {
    if (!map.has(page)) map.set(page, { page, lead: null, started: false, ready: false, anyReady: false })
    return map.get(page)
  }
  for (let page = start + 1; page <= final; page++) at(page)
  for (const [current, begin, end] of r.ranges) {
    if (end - begin <= 300 * 1024) continue // Exclude boundary and dictionary reads.
    const row = at(matchImage(index, begin, end))
    assert.equal(row.lead, null, 'Multiple body reads for page ' + row.page)
    row.lead = row.page - current
  }
  for (const [i, tiles] of r.tiles.entries()) {
    for (const [, event, delta, scale] of tiles) {
      const row = at(start + i + 1 + delta)
      if (event === 1) row.anyReady = true
      // Scheduler events carry the requested scale, independent of DPR.
      // The deterministic turn journey starts at 150% zoom.
      if (scale >= 1.5) continue
      if (event === 0) row.started = true
      if (event === 1) row.ready = true
    }
  }
  const pages = [...map.values()].sort((a, b) => a.page - b.page)
  const mid = pages.filter(p => p.page > start && p.page < final)
  function group(lead, list) {
    return { lead, pages: list.length, started: list.filter(p => p.started).length,
      ready: list.filter(p => p.ready).length, anyReady: list.filter(p => p.anyReady).length }
  }
  const leads = [...new Set(mid.map(p => p.lead).filter(n => n !== null))].sort((a, b) => a - b)
  const distribution = leads.map(n => group(n, mid.filter(p => p.lead === n)))
  distribution.push(group('no body', mid.filter(p => p.lead === null)),
    group('>=3', mid.filter(p => p.lead >= 3)),
    group('<3', mid.filter(p => p.lead !== null && p.lead < 3)),
    group('901-999', mid), group('1000', [at(final)]), group('>1000', pages.filter(p => p.page > final)))
  return { variant: r.variant, blank: r.turns.blank, distribution, pages }
}

try {
  const index = readIndex()
  const results = reports.flatMap(file => records(file)
    .filter(r => r.layout === 'plates' && r.mode === 'rapid' && !String(r.variant).includes('T'))
    .map(r => ({ file, ...analyze(index, r) })))
  assert(results.length, 'No matching non-T rapid plates profiles')
  if (args.includes('--json')) console.log(JSON.stringify(results, null, 2))
  else {
    console.log('Lead = image page minus input page at body request. Per-lead rows cover 901-999.')
    console.log('started/ready count preview pages. anyReady includes exact tiles. Neither proves a DOM commit.')
    for (const { variant, file, blank, distribution } of results) {
      console.log(variant, file, 'blank frames', blank)
      console.table(distribution)
    }
  }
} finally {
  closeSync(fd)
}
