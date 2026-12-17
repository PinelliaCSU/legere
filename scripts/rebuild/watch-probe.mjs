// Observe the Vite development watcher in this checkout, without opening a
// network port. Both configurations run against the very same file tree.
import { createServer } from 'vite'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { createHash } from 'node:crypto'

const [config, out] = process.argv.slice(2)
assert(config && out, 'node scripts/rebuild/watch-probe.mjs <vite.config.ts> <out.json>')
const root = process.cwd()
const start = performance.now()
const ready = Promise.withResolvers()
const watcherCounts = () => process.getActiveResourcesInfo().reduce((n,t) =>
  n + Number(t==='FSEventWrap' || t==='StatWatcher'),0)
const server = await createServer({
  root,configFile:resolve(config),logLevel:'error',server:{middlewareMode:true,hmr:false},
  plugins:[{name:'legere-watch-probe',configureServer(s) {
    s.watcher.once('ready',()=>ready.resolve())
    s.watcher.once('error',e=>ready.reject(e))
  }}],
})
const timer = setTimeout(()=>ready.reject(new Error('Watcher never became ready')),240000)
try {
  await ready.promise
  const report = {
    node:process.version,configSha256:createHash('sha256').update(await readFile(config)).digest('hex'),
    readyMs:+(performance.now()-start).toFixed(2),watchers:watcherCounts(),
    rss:process.memoryUsage().rss,watchedFolders:0,watchedEntries:0,
    sources:0,scratch:0,rustTarget:0,public:0,
  }
  for (const [folder,entries] of Object.entries(server.watcher.getWatched())) {
    const rel = relative(root,folder).replaceAll('\\','/')+'/'
    if (rel.startsWith('../')) continue
    report.watchedFolders++
    report.watchedEntries += entries.length
    if (rel.startsWith('src/')) report.sources += entries.length
    if (rel.startsWith('.tmp/')) report.scratch += entries.length
    if (rel.startsWith('public/')) report.public += entries.length
    if (rel.startsWith('src-tauri/target/')) report.rustTarget += entries.length
  }
  assert(report.sources>0 && report.public>0)
  await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'})
  console.log(report)
} finally {
  clearTimeout(timer)
  await server.close()
}
