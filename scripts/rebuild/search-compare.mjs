// Replay the repository's unmodified 300-page PDF.js benchmark in each tree.
// Preserve all three queries, six cache-on/cache-off pairs per observation and
// the benchmark's own complete page/range/snippet equality assertions.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { cpus } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify, parseArgs } from 'node:util'
import { buildPdf } from '../bench/gen-pdf.mjs'

const { values } = parseArgs({ options: {
  baseline:{type:'string',default:'.tmp/rebuild/base'},
  subject:{type:'string',default:'.'},
  out:{type:'string',default:'.tmp/rebuild/search-300.json'},
  rounds:{type:'string',default:'1'},
} })
const rounds = Number(values.rounds)
assert(Number.isSafeInteger(rounds) && rounds > 0)
const roots = { A: resolve(values.baseline), B: resolve(values.subject) }
assert.notEqual(roots.A, roots.B)
const sha = value => createHash('sha256').update(value).digest('hex')
const bench = 'scripts/bench/search.mjs'
const both = async file => {
  const hashes = await Promise.all(Object.values(roots).map(async root => sha(await readFile(join(root,file)))))
  assert.equal(hashes[0], hashes[1], 'Different benchmark inputs: '+file)
  return hashes[0]
}
const result = { node:process.version, pages:300, pairsPerRun:6,
  runnerSha256:await both(bench), generatorSha256:await both('scripts/bench/gen-pdf.mjs'),
  fixtureSha256:sha(buildPdf({pages:300}).buffer), observations:[], summary:{} }
const save = () => writeFile(values.out,JSON.stringify(result,null,2)+'\n')
function hostSnapshot() {
  const times = cpus().map(c=>c.times)
  return {idle:times.reduce((n,t)=>n+t.idle,0),total:times.flatMap(t=>Object.values(t)).reduce((n,t)=>n+t,0)}
}
for (const variant of 'ABBA'.repeat(rounds)) {
  const started = new Date().toISOString()
  const start = hostSnapshot()
  const t = performance.now()
  const { stdout } = await promisify(execFile)(process.execPath,[bench],{cwd:roots[variant],windowsHide:true})
  const durationMs = +(performance.now()-t).toFixed(2)
  const end = hostSnapshot()
  const busyPercent = +(100*(1-(end.idle-start.idle)/(end.total-start.total))).toFixed(1)
  const cache = stdout.match(/pages 300 estimated search cache bytes (\d+)/)
  assert(cache, 'missing cache measurement')
  const rows = [...stdout.matchAll(/│\s*\d+\s*│\s*'([^']+)'\s*│\s*(\d+)\s*│\s*(\d+)\s*│\s*(\d+)\s*│/g)]
    .map(([,query,hits,uncachedMs,cachedMs]) => ({ query,hits:+hits,uncachedMs:+uncachedMs,cachedMs:+cachedMs }))
  assert.deepEqual(rows.map(r=>[r.query,r.hits]),[['viewport',1136],['cache',1182],['range request',15]])
  result.observations.push({variant,started,durationMs,busyPercent,cacheBytes:Number(cache[1]),rows})
  console.log(variant,rows.map(r=>r.cachedMs))
  await save()
}
const median = xs => {
  xs.sort((a,b)=>a-b)
  return (xs[Math.floor(xs.length/2)] + xs[Math.floor((xs.length-1)/2)])/2
}
for (const variant of 'AB') {
  const runs = result.observations.filter(r=>r.variant===variant)
  result.summary[variant] = runs[0].rows.map(({query,hits},i) => ({query,hits,
    uncachedMs:median(runs.map(r=>r.rows[i].uncachedMs)),cachedMs:median(runs.map(r=>r.rows[i].cachedMs))}))
}
await save()
