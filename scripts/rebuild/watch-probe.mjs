// Observe the Vite development watcher in this checkout, without opening a
// network port. Both configurations run against the very same file tree.
import { createServer } from 'vite'
import assert from 'node:assert/strict'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { stableWatch, watchSample } from './watch-sample.mjs'

const [config, out] = process.argv.slice(2)
assert(config && out, 'node scripts/rebuild/watch-probe.mjs <vite.config.ts> <out.json>')
const root = process.cwd()
const configSha256 = createHash('sha256').update(await readFile(config)).digest('hex')
const inputs = async dir => (await readdir(dir,{recursive:true})).map(s=>dir+'/'+s.replaceAll('\\','/'))
const expected = [...await inputs('src'),...await inputs('public')]
const start = performance.now()
const ready = Promise.withResolvers()
const watcherCounts = () => process.getActiveResourcesInfo().reduce((n,t) =>
  n + Number(t==='FSEventWrap' || t==='StatWatcher'),0)
let failure
const server = await createServer({
  root,configFile:resolve(config),logLevel:'error',server:{middlewareMode:true,hmr:false},
  plugins:[{name:'legere-watch-probe',configureServer(s) {
    s.watcher.once('ready',()=>ready.resolve(performance.now()-start))
    s.watcher.on('error',e=>{ failure=e; ready.reject(e) })
  }}],
})
const limit = 240000
const timer = setTimeout(()=>ready.reject(new Error('Watcher never became ready')),limit)
try {
  const readyMs = +(await ready.promise).toFixed(2)
  const quietMs = 2000
  const stable = stableWatch(quietMs)
  let firstCompleteMs, samples=0
  while (true) {
    if (failure) throw failure
    const counts = watchSample(root,server.watcher.getWatched(),expected)
    const watchers = watcherCounts()
    const elapsed = +(performance.now()-start).toFixed(2)
    if (elapsed>limit) throw Error('Watcher did not settle with full source and public coverage')
    if (!counts.missing) firstCompleteMs ??= elapsed
    samples++
    const sample = { watchers,...counts }
    if (stable(elapsed,sample)) {
      assert(counts.sources>0 && counts.public>0 && counts.missing===0)
      const report = { node:process.version,configSha256,readyMs,firstCompleteMs,
        settledMs:elapsed,quietMs,samples,rss:process.memoryUsage().rss,...sample }
      await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'})
      console.log(report)
      break
    }
    await delay(500)
  }
} finally {
  clearTimeout(timer)
  await server.close()
}
