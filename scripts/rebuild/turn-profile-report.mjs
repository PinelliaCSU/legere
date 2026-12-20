// Aggregate diagnostic observations separately from timed ABBA runs.
// Each row covers every key and every observed HTTP request, including
// those followed by cancellation. Never filter slow or blank frames.
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { createHash } from 'node:crypto'
import manifest from '../../package.json' with { type: 'json' }
import assert from 'node:assert/strict'

const inputs = process.argv.slice(2).sort()
assert(inputs.length, 'Supply diag-turn-<case>-<layout>-<action>-<rate>.json paths')
const stats = values => {
  const a = values.filter(Number.isFinite).sort((a,b)=>a-b)
  if (!a.length) return {n:0}
  return { n:a.length, p50:a[Math.floor(a.length / 2)], p95:a[Math.ceil(.95 * a.length) - 1], max:a.at(-1) }
}
const records = []
for (const path of inputs) {
  const file = basename(path)
  const match = /^diag-turn-([A-Z0-9]+)-(range|compact|mixed|plates)-(repeat|rapid)-([13])\.json$/.exec(file)
  assert(match,file)
  const [,variant,layout,mode,rate] = match
  const bytes = await readFile(path)
  const observation = JSON.parse(bytes)
  const {turns:t,profile:{ranges,rows}} = observation
  assert(observation.isolated && ['1.3.0',manifest.version].includes(observation.version))
  assert(observation.sample.endsWith('/'+layout+'-1200.pdf'))
  assert((observation.cpuRate??1)===Number(rate) && t.mode===mode)
  assert(t.steps===100 && t.start===900 && t.final===1000 && observation.savedPage===1000)
  assert(rows.length===100 && rows.every((r,i)=>r.page===i+901))
  assert(t.settleMs>0 && t.gap<=1 && t.lag===0 && t.peakCacheBytes<=256*1024**2)
  assert(observation.shutdowns.length===1 && observation.shutdowns[0].withinLimit)
  assert(ranges.every(r=>r.status===206 && Number.isFinite(r.headersMs) &&
    r.end>r.start && r.end-r.start<=8*1024**2))
  assert(layout==='mixed' || ranges.length)
  records.push({
    file,variant,layout,mode,rate:Number(rate),hash:observation.hash,
    programs:observation.programs,environment:observation.environment,
    ...(layout==='plates' ? { tiles:rows.map(r=>r.tiles), turns:t } : {}),
    reportSha256:createHash('sha256').update(bytes).digest('hex'),
    frames:t.framesMs,blank:t.blank,seenPages:t.seenPages,pagesCommitted:t.pagesCommitted,
    settleMs:t.settleMs,lag:t.lag,slots:t.peakSlots,
    counts:t.counts,peakCacheBytes:t.peakCacheBytes,
    pending:stats(rows.map(r=>r.pending)),measure:stats(rows.flatMap(r=>r.measure)),
    nonCurrent:stats(rows.flatMap(r=>r.start.filter(offset=>offset!==0))),
    ready:stats(rows.flatMap(r=>r.ready)),headersMs:stats(ranges.map(r=>r.headersMs)),
    sequential:ranges.filter((r,i)=>i && ranges[i-1].end===r.start).length,
    rangeBytes:ranges.reduce((sum,r)=>sum+r.end-r.start,0),
    ranges:ranges.map(r=>[r.page,r.start,r.end,r.headersMs]),
  })
}
assert.equal(new Set(records.map(r=>r.file)).size,records.length)
console.log(JSON.stringify({schema:1,rangeColumns:['page','begin','endExclusive','headersMs'],records},null,2))
