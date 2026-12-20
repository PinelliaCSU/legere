// Windows release integration. Drive only our own isolated WebView2, with the
// ephemeral debugging port read from its freshly created user data directory.
import packageInfo from '../../package.json' with { type: 'json' }
import assert from 'node:assert/strict'
import { checkTurns } from './turn-validation.mjs'
import { spawn, execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, mkdtemp, realpath, readdir, copyFile, utimes, writeFile, lstat, rm } from 'node:fs/promises'
import { join, resolve, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { parseArgs, promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { checkOpenDeadline, observeOpen } from './observe-open.mjs'

const { values } = parseArgs({ options: {
  exe: { type: 'string', default: 'src-tauri/target/release/legere.exe' },
  samples: { type: 'string', default: '.tmp/rebuild/browser-pdfs' },
  file: { type: 'string', default: 'transport/range-1200.pdf' },
  out: { type: 'string' },
  mode: { type: 'string', default: 'continuous' },
  indexing: { type: 'boolean' },
  shelf: { type: 'boolean' },
  exercise: { type: 'boolean' },
  'volume-index': { type: 'boolean' },
  turns: { type: 'string' },
  'turn-profile': { type:'boolean' },
  'frame-trace': { type:'boolean' },
  'cpu-rate': { type: 'string' },
  observe: { type: 'boolean' },
  integration: { type: 'boolean' },
  audit: { type: 'boolean' },
  standby: { type: 'boolean' },
  uia: { type: 'boolean' },
  'verify-assets': { type: 'boolean' },
  seams: { type: 'boolean' },
  plate: { type: 'boolean' },
  deep: { type: 'boolean' },
  soak: { type: 'boolean' },
  cycles: { type: 'string' },
  retention: { type: 'boolean' },
  catalog: { type: 'string' },
  keep: { type: 'boolean' },
  upgrade: { type: 'boolean' },
  baseline: { type: 'string', default: '.tmp/rebuild/v12.exe' },
  restore: { type: 'string', default: 'src-tauri/target/release/examples/restore_v12.exe' },
} })
assert.equal(process.platform, 'win32')
const programDigests = new Set()
async function guardedExecutable(path) {
  const exe = await realpath(path)
  const binary = await readFile(exe)
  assert(binary.includes('LEGERE_TEST_ROOT') && binary.includes('ready.json'), 'Executable lacks strict test isolation')
  programDigests.add(createHash('sha256').update(binary).digest('hex'))
  return exe
}
let exe = await guardedExecutable(values.upgrade ? values.baseline : values.exe)
const manifest = (await readFile(join(values.samples, 'manifest.json'), 'utf8').then(JSON.parse)).files
const sample = manifest.find(s => s.path === values.file)
assert(['continuous', 'single'].includes(values.mode))
if (values['cpu-rate']!==undefined) assert(values.turns && values['cpu-rate']==='3')
if (values['turn-profile']) assert(values.turns==='rapid' || values.turns==='repeat')
if (values['frame-trace']) assert(values.turns==='scroll' && values.observe && !values['cpu-rate'])
if (values.turns) {
  assert(['rapid', 'repeat', 'scroll'].includes(values.turns))
  const plates = values.file==='extra/plates-1200.pdf'
  if (plates) {
    assert.equal(sample?.sha256,'04bc79e65dd2255eba2baef6f6d5b8ef1ceac6470e8abcf502941f743b5a954d')
    assert.equal(sample.pages,1200)
    assert.equal(values.mode,'single')
  }
  assert(plates || values.file==='transport/range-1200.pdf' ||
    (values['turn-profile'] && ['reader/mixed-1200.pdf','transport/compact-1200.pdf'].includes(values.file)))
  assert.equal(values.mode, values.turns === 'scroll' ? 'continuous' : 'single')
  assert(!values.exercise && values.observe)
}
assert(sample && /^(reader|transport|extra)\/[\w.-]+\.pdf$/.test(sample.path))
const fixture = join(values.samples, sample.path)
async function checkSample(path, entry) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  assert.equal(hash.digest('hex'), entry.sha256)
}
await checkSample(fixture, sample)
const roots = []
async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'legere-desktop-'))
  roots.push(root)
  const dirs = await Promise.all(['data','logs','webview','books'].map(async name => {
    const dir = join(root, name)
    await mkdir(dir)
    return dir
  }))
  return [root,...dirs]
}
let [root, data, logs, webview, library] = await workspace()
const copy = async (src, name) => {
  const path = join(library, name)
  await copyFile(src, path)
  await utimes(path, 1577836800, 1577836800)
}
await copy(fixture, 'target.pdf')
const include = async (relative, name) => {
  const entry = manifest.find(s => s.path === relative)
  const file = join(values.samples, relative)
  assert(entry)
  await checkSample(file, entry)
  await copy(file, name)
}
if (values.indexing) await include('extra/background-12000.pdf', 'background.pdf')
if (values['volume-index']) {
  assert(values.indexing && values.exercise && values.observe && values.mode==='continuous')
  assert.equal(sample.sha256,'04bc79e65dd2255eba2baef6f6d5b8ef1ceac6470e8abcf502941f743b5a954d')
}
if (values.integration) await include('reader/short-12.pdf', 'second.pdf')
if (values.integration) assert(values.indexing && !values.exercise, 'Use --integration --indexing without --exercise')
if (values.uia) assert(values.audit, 'Use --uia with --audit')
if (values['verify-assets']) assert((values.audit || values.integration) && !values.observe,
  'Verify embedded resources during untimed auditing or integration only')
if (values.seams) assert(['extra/scan-35mp.pdf','extra/raw-35mp.pdf'].includes(values.file))
if (values.deep) assert(values.file==='extra/background-12000.pdf' && sample.pages===12000 &&
  values.mode==='continuous' && values.observe && !values.turns && !values.catalog && !values.shelf &&
  !values.indexing && !values.upgrade && !values.integration && !values.audit && !values.standby)
if (values.plate) assert(values.file==='extra/plates-1200.pdf' && !values.exercise && !values.turns &&
  !values.audit && !values.integration && !values.upgrade && !values.shelf && !values.catalog && !values.standby)
if (values.soak) assert(!values.audit && !values.exercise && !values.upgrade && !values.integration &&
  !values.turns && !values.catalog && !values.indexing && !values.observe && !values.plate &&
  ['transport/range-1200.pdf','extra/plates-1200.pdf'].includes(values.file) && values.mode==='single')
if (values.cycles!==undefined) assert(values.soak && ['12','60'].includes(values.cycles))
if (values.retention) assert(values.soak && values.cycles==='60')
if (values.audit) assert(!values.exercise && !values.upgrade && !values.integration &&
  values.file==='transport/range-1200.pdf' && values.mode==='continuous')
const result = values.catalog ? { booksA:Number(values.catalog),booksB:3 } :
  { sample: values.file, hash: sample.sha256, mode: values.mode, indexing: !!values.indexing }
const launch = () => spawn(exe, [], { windowsHide: true, stdio: 'ignore', env: {
  ...process.env, LEGERE_TEST_ROOT: root, LEGERE_DATA_DIR: data, LEGERE_LOG_DIR: logs,
  LEGERE_WEBVIEW_DATA_DIR: webview, WEBVIEW2_USER_DATA_FOLDER: webview,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=0',
  LEGERE_LOG: 'info,legere_lib::protocol=debug,legere_lib=debug',
} })
// Hold the worker lease in this independent Node process. A second browser
// must never share the primary WebView profile, even on a disposable library.
let lease
if (values.standby) {
  assert(!values.upgrade && !values.indexing && !values.catalog && !values.soak &&
    !values.exercise && !values.audit && !values.turns && !values.shelf && !values.seams)
  const { DatabaseSync } = await import('node:sqlite')
  lease = new DatabaseSync(join(data, 'legere.worker.lock'))
  lease.exec('BEGIN IMMEDIATE')
}
let app = launch(), connection, monitor
const shutdowns = []
let wroteReport = false
async function saveReport() {
  if (!values.out) return
  await writeFile(values.out, JSON.stringify({ ...result, programs:[...programDigests], shutdowns },null,2)+'\n')
  wroteReport = true
}
async function stopApp() {
  if (monitor && monitor.exitCode === null) monitor.kill()
  connection?.close()
  if (app.exitCode !== null || app.signalCode) {
    console.error('Child exited before WM_CLOSE', app.exitCode, app.signalCode)
    return false
  }
  // A WebView helper may also have a top-level window. Send exactly one
  // WM_CLOSE to our reader, verifying the marker, child image, PID and title.
  const script = fileURLToPath(new URL('./close-window.ps1', import.meta.url))
  let receiver
  try {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile','-NonInteractive','-File',script],
      { windowsHide:true, timeout:6000,
        env:{...process.env,LEGERE_TEST_PID:String(app.pid),LEGERE_TEST_EXE:exe,LEGERE_TEST_ROOT:root} })
    receiver = JSON.parse(stdout)
  } catch (error) {
    console.error('Could not deliver WM_CLOSE', error.code, error.stderr?.slice(0,300))
  }
  const start = performance.now()
  for (let n=0; n<80 && app.exitCode === null; ++n) await delay(50)
  const entry = { withinLimit:!!receiver && app.exitCode===0, code:app.exitCode, ...receiver,
    afterCommandMs:Math.round(performance.now()-start) }
  shutdowns.push(entry)
  if (app.exitCode === null) {
    // An extra observation window is diagnostic only. The original cutoff
    // still fails the run even if the process goes on to return zero.
    const status = [
      '$p=Get-Process -Id ([int]$env:LEGERE_TEST_PID) -ErrorAction Stop',
      'if ($p.Path -ne $env:LEGERE_TEST_EXE) { throw "unexpected process" }',
      '[pscustomobject]@{window=($p.MainWindowHandle -ne 0);responding=$p.Responding;threads=$p.Threads.Count} | ConvertTo-Json -Compress'
    ].join('; ')
    try {
      const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile','-NonInteractive','-Command',status],
        { windowsHide:true, timeout:6000, env:{...process.env,LEGERE_TEST_PID:String(app.pid),LEGERE_TEST_EXE:exe} })
      entry.state = JSON.parse(stdout)
    } catch { entry.state = null }
    for (let n=0;n<180 && app.exitCode===null;n++) await delay(50)
    entry.finalCode = app.exitCode
    entry.observedMs = Math.round(performance.now()-start)
    if (app.exitCode === null) {
      app.kill()
      for (let n=0;n<20 && app.exitCode===null && !app.signalCode;n++) await delay(50)
    }
    const files = (await readdir(logs)).filter(f=>f.startsWith('legere.log'))
    entry.events = (await Promise.all(files.map(f=>readFile(join(logs,f),'utf8')))).join('\n')
      .match(/window\.(close_requested|destroyed|resources_released)\b/g) ?? []
    entry.panic = (await readdir(logs)).includes('panic.log')
    console.error('Child still running four seconds after WM_CLOSE',JSON.stringify(entry))
    return false
  }
  if (app.exitCode !== 0) console.error('Child returned a nonzero exit', app.exitCode, app.signalCode)
  return entry.withinLimit
}
async function cleanup(root) {
  if (values.keep) return console.error('Retained disposable test root',root)
  const absolute = await realpath(root)
  const parent = await realpath(tmpdir())
  assert.equal(dirname(absolute),parent)
  assert(/^legere-desktop-[a-zA-Z0-9]{6}$/.test(basename(absolute)))
  assert(!(await lstat(root)).isSymbolicLink())
  assert.equal(absolute,join(parent,basename(root)))
  // Only this invocation's freshly created directory is eligible for cleanup.
  // Node removes symlinks as links, never follows them on recursive removal.
  await rm(absolute,{ recursive:true, maxRetries:8, retryDelay:150 })
}
const memory = []
async function startMonitor() {
  monitor = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    fileURLToPath(new URL('./working-set.ps1', import.meta.url)), '-AppProcessId', String(app.pid),
    ...(values.soak ? ['-Seconds', '900'] : []),...(values.retention ? ['-Detailed'] : [])],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  createInterface({ input: monitor.stdout }).on('line', line => {
    const [ms,hostBytes,webViewBytes,children,hostPrivate,webViewPrivate,rendererPrivate,gpuPrivate] =
      line.split(',').map(Number)
    if (hostBytes && webViewBytes) memory.push({ms,hostBytes,webViewBytes,children,
      hostPrivate,webViewPrivate,rendererPrivate,gpuPrivate})
  })
  await wait('working sets', () => {
    if (monitor.exitCode !== null) throw Error('Working set sampler exited early')
    return memory.length
  })
}
const wait = async (name, fn, timeout = 30000) => {
  const end = performance.now() + timeout
  do {
    if (app.exitCode !== null) throw Error('Test application exited during ' + name + ' code=' + app.exitCode)
    const value = await fn()
    if (value) return value
    await delay(40)
  } while (performance.now() < end)
  throw Error('Timeout during ' + name)
}
const load = path => readFile(path, 'utf8').catch(() => '')
const normalize = s => resolve(s.replace(/^\\\\\?\\/, '')).toLowerCase()
async function connect() {
  const ready = await wait('strict startup', async () => {
    const body = await load(join(root, 'ready.json'))
    if (!body) return false
    try { const data = JSON.parse(body); return data.pid === app.pid && data } catch { return false }
  })
  assert.equal(ready.pid, app.pid)
  assert.equal(normalize(ready.database), normalize(join(data,'legere.db')))
  assert.equal(normalize(ready.webview), normalize(webview))
  assert.equal(normalize(ready.logs), normalize(logs))
  const { port, page } = await wait('packaged URL in isolated WebView2', async () => {
    for (const sub of ['EBWebView', '']) {
      const content = await load(join(webview, sub, 'DevToolsActivePort'))
      const [raw, browser] = content.trim().split(/\r?\n/)
      const port = Number(raw)
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !browser?.startsWith('/devtools/browser/')) continue
      // A restart may leave the previous port file briefly visible. Recheck
      // its private browser token before selecting a page, even on localhost.
      const json = async name => fetch('http://127.0.0.1:' + port + '/json/' + name,
        { redirect:'error', signal:AbortSignal.timeout(1500) }).then(r => r.json()).catch(() => undefined)
      const version = await json('version')
      if (!version?.webSocketDebuggerUrl || new URL(version.webSocketDebuggerUrl).pathname !== browser) continue
      const tabs = await json('list')
      const page = tabs?.find(tab => tab.type === 'page' && /^https?:\/\/tauri\.localhost\//.test(tab.url))
      if (page) return { port, page }
    }
  })
  const endpoint = new URL(page.webSocketDebuggerUrl)
  assert(['localhost', '127.0.0.1'].includes(endpoint.hostname) && Number(endpoint.port) === port)
  const ws = connection = new WebSocket(endpoint)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  const pending = new Map()
  let serial = 0
  ws.onmessage = event => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  }
  return (method, params) => new Promise((res, rej) => {
    const id = ++serial
    const timer = setTimeout(() => { pending.delete(id); rej(Error('Timeout ' + method)) }, 45000)
    pending.set(id, msg => {
      clearTimeout(timer)
      if (msg.error) rej(Error(msg.error.message))
      else res(msg.result)
    })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function verify() {
  let send = await connect()
  const evaluate = async expression => {
    const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
    return reply.result.value
  }
  const invoke = (name, args = {}) => evaluate(
    'window.__TAURI_INTERNALS__.invoke(' + JSON.stringify(name) + ',' + JSON.stringify(args) + ')' +
    '.catch(err=>{throw Error(' + JSON.stringify(name + ': ') + '+(err?.code??"IPC failed"))})')
  await wait('React mount', () => evaluate('!!document.querySelector(".lg-shell")'))
  const info = await invoke('app_info')
  assert.equal(normalize(info.dbPath), normalize(join(data,'legere.db')))
  assert((await readdir(logs)).some(name => name.startsWith('legere.log')))
  result.version = info.version
  result.isolated = true
  if (values['verify-assets']) {
    assert.equal(info.version,packageInfo.version)
    const {verifyEmbeddedAssets} = await import('./embedded-assets.mjs')
    result.assets = await verifyEmbeddedAssets(evaluate)
  }
  const pause = paused => invoke('index_pause', { paused, source: 'manual' })
  if (values.standby) {
    assert.equal(info.version, packageInfo.version)
    const ownership = await wait('external worker', async () => {
      const status = await invoke('index_status')
      return status.workerOwner === 'external' && status
    })
    const denied = await evaluate(`window.__TAURI_INTERNALS__.invoke('index_pause',
      { paused:true, source:'manual' }).then(() => 'accepted', err => err.code)`)
    assert.equal(denied, 'E_BUSY')
    const added = await invoke('library_root_add', { path:library })
    await invoke('library_scan_now', { rootId:added.id })
    const queue = await wait('queue held by peer', async () => {
      const status = await invoke('index_status')
      return status.queued === 1 && status
    })
    assert(!queue.running && !queue.paused && !queue.manualPaused)
    await wait('remote progress in UI', () => evaluate(
      'document.querySelector(".lg-status")?.textContent.includes("其他窗口管理索引")'))
    const start = performance.now()
    lease.close()
    lease = undefined
    const local = await wait('lease takeover', async () => {
      const status = await invoke('index_status')
      return status.workerOwner === 'local' && status
    }, 8000)
    const takeoverMs = Math.round(performance.now() - start)
    await pause(true)
    const paused = await invoke('index_status')
    assert(paused.paused && paused.manualPaused)
    await pause(false)
    const complete = await wait('single publication', async () => {
      const status = await invoke('index_status')
      return status.documentsIndexed === 1 && !status.running && !status.queued && status
    })
    assert(!complete.paused && !complete.manualPaused)
    await wait('status cleared', () => evaluate(
      '!document.querySelector(".lg-status")?.textContent.includes("其他窗口管理索引")'))
    result.standby = { initial:ownership.workerOwner, denied, queued:queue.queued, held:!queue.running,
      owner:local.workerOwner, takeoverMs, paused:paused.manualPaused, indexed:complete.documentsIndexed }
    await saveReport()
    return
  }
  // The DB ready marker confirms isolation, not worker ownership. Like
  // IndexPauseButton, wait for the local lease before issuing a manual
  // command. Do this in setup, before seeding or timing either version.
  const preparation = performance.now()
  const initial = await invoke('index_status')
  let owner = initial.workerOwner
  if (info.version==='1.3.0' || info.version===packageInfo.version) {
    if (owner==='starting') {
      owner = await wait('initial worker ownership',async()=>{
        const status = await invoke('index_status')
        return status.workerOwner!=='starting' && status.workerOwner
      },8000)
    }
    assert.equal(owner,'local','Unexpected peer in fresh isolated library')
  }
  result.workerPreparation = { initial:initial.workerOwner, owner, ms:Math.round(performance.now()-preparation) }
  await pause(true)
  assert((await invoke('index_status')).paused)
  if (values.catalog) {
    assert(['201','2001'].includes(values.catalog) && result.version===packageInfo.version)
    assert(!values.audit && !values.integration && !values.indexing && !values.upgrade && !values.exercise)
    const { runCatalog } = await import('./desktop-catalog.mjs')
    result.catalog = await runCatalog({ invoke, pause, evaluate, wait, root, books:result.booksA })
    console.log(JSON.stringify(result))
    await saveReport()
    return
  }
  const added = await invoke('library_root_add', { path: library })
  await invoke('library_scan_now', { rootId: added.id })
  const { items } = await invoke('document_list', { query: { sort: 'name', order: 'asc', offset: 0, limit: 20 } })
  const documentId = items.find(i => i.fileName === 'target.pdf')?.id
  assert(documentId)
  const backgroundId = items.find(i => i.fileName === 'background.pdf')?.id
  if (values.shelf) {
    assert(!values.indexing && !values.exercise && !values.upgrade && !values.soak)
    await send('Page.enable',{})
    const {identifier} = await send('Page.addScriptToEvaluateOnNewDocument',{source:`
      (() => {
        const sample=window.__shelf={}
        const tick=()=>{
          if (document.querySelector('.lg-shell')) sample.shell ??= performance.now()
          const button=document.querySelector('.lg-shelf-title[data-document-id="${documentId}"]')
          if (!button?.getClientRects().length) return requestAnimationFrame(tick)
          sample.visible=performance.now()
          const resources=performance.getEntriesByType('resource').filter(r=>r.name.endsWith('.js'))
          sample.scripts=resources.length
          sample.jsBytes=resources.reduce((sum,r)=>sum+r.decodedBodySize,0)
          sample.engine=resources.some(r=>/\\/engine-/.test(r.name))
        }
        requestAnimationFrame(tick)
      })()
    `})
    await send('Page.reload',{ignoreCache:true})
    const s=await wait('visible synthetic book',()=>evaluate('window.__shelf?.visible && window.__shelf').catch(()=>false))
    await send('Page.removeScriptToEvaluateOnNewDocument',{identifier})
    result.shelf={...s,heap:await send('Runtime.getHeapUsage',{})}
    assert(s.visible>=s.shell && s.shell>0)
  }
  if (values.soak) {
    assert.equal(info.version,packageInfo.version)
    const { soak } = await import('./desktop-soak.mjs')
    result.soak = await soak({documentId,evaluate,invoke,send,wait,memory,startMonitor,
      cycles:Number(values.cycles??12),retention:values.retention})
    await saveReport()
    const { collected } = result.soak
    for (const run of result.soak.runs) {
      assert.equal(run.savedPage,1000)
      checkTurns(run.trip)
    }
    assert(collected.page.sampled>0 && collected.page.pixels===0, 'Sampled canvas pixels still held')
    assert.equal(collected.page.retained,0,'Sampled canvas objects still held after collection')
    return
  }
  if (values.upgrade) {
    assert.equal(info.version,'1.2.0')
    assert(!values.indexing && !values.exercise && !values.integration && sample.pages === 1200)
    const read = () => invoke('progress_get',{documentId})
    const marks = async () => (await invoke('bookmark_list',{documentId})).map(b => b.pageNo).sort((a,b) => a-b)
    const count = () => invoke('search_global_count',{params:{
      query:'DEEPANCHOR', mode:'phrase', hitsPerDocument:3, documentOffset:0, documentLimit:20,
    }})
    const checkPage = n => wait('resume ' + n, () => evaluate(
      'document.querySelector(".lg-page-capsule b")?.textContent === "'+n+'" && !!document.querySelector(\'[data-page="'+n+'"] canvas\')'
    ).catch(() => false))
    const bookmark = pageNo => invoke('bookmark_create',{ documentId,pageNo,title:'Test '+pageNo,note:null,color:null })
    const restart = async (path, expected) => {
      exe = await guardedExecutable(path)
      await delay(700)
      app = launch()
      send = await connect()
      await wait('React mount after restart', () => evaluate('!!document.querySelector(".lg-shell")').catch(() => false))
      const actual = await invoke('app_info')
      assert.equal(normalize(actual.dbPath), normalize(join(data,'legere.db')))
      assert.equal(actual.version,expected)
    }
    await invoke('index_enqueue',{ documentId,priority:0 })
    await pause(false)
    await wait('initial publication',async () => (await invoke('index_status')).documentsIndexed === 1)
    await invoke('progress_save',{progress:{ documentId,pageNo:900,scrollRatio:0,zoom:1.5,
      mode:'continuous',updatedAt:new Date().toISOString() }})
    await invoke('document_touch_opened',{id:documentId})
    await invoke('settings_set',{key:'reader.lastDocumentId',value:String(documentId)})
    await invoke('settings_set',{key:'ui.homePattern',value:'false'})
    await bookmark(900)
    const before = result.before = { page:(await read()).pageNo,bookmarks:await marks(),count:await count() }
    assert.deepEqual(before,{page:900,bookmarks:[900],count:{documents:1,pages:1}})
    assert(await stopApp(),'Cannot close baseline')
    await restart(values.exe,packageInfo.version)
    await checkPage(900)
    const candidates = (await readdir(data)).filter(f => f.endsWith('.v1.bak'))
    assert.equal(candidates.length,1)
    const backup = join(data,candidates[0])
    const fingerprint = async () => createHash('sha256').update(await readFile(backup)).digest('hex')
    const signature = await fingerprint()
    result.afterUpgrade = { page:(await read()).pageNo,bookmarks:await marks(),count:await count() }
    assert.deepEqual(result.afterUpgrade,before)
    assert.equal((await invoke('settings_get_all'))['ui.homePattern'],'false')
    await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{ key:'ArrowRight' }))")
    await checkPage(901)
    await wait('persist new progress',async () => (await read()).pageNo === 901)
    await bookmark(901)
    await invoke('settings_set',{key:'ui.homePattern',value:'true'})
    assert(await stopApp(),'Cannot close upgraded app')
    const dest = join(root,'offline-restore')
    const restore = await realpath(values.restore)
    const { stdout } = await promisify(execFile)(restore,[backup,join(data,'legere.db'),dest],{
      windowsHide:true, timeout:30000,
    })
    const report = JSON.parse(stdout)
    result.exported = (await readdir(dest)).sort()
    result.originalBackupUnchanged = signature === await fingerprint()
    assert(result.originalBackupUnchanged && result.exported.includes('unmerged.json') &&
      result.exported.includes('reading-v13.sqlite') && report)
    const fresh = await workspace()
    ;[root,data,logs,webview,library] = fresh
    await copyFile(join(dest,'legere.db'),join(data,'legere.db'))
    await restart(values.baseline,'1.2.0')
    await checkPage(901)
    result.afterRollback = { page:(await read()).pageNo,bookmarks:await marks(),count:await count() }
    assert.deepEqual(result.afterRollback,{page:901,bookmarks:[900,901],count:before.count})
    assert.equal((await invoke('settings_get_all'))['ui.homePattern'],'true')
    await saveReport()
    console.log(JSON.stringify(result))
  } else if (values.integration) {
    const secondId = items.find(i => i.fileName === 'second.pdf')?.id
    assert(backgroundId && secondId && sample.pages === 1200)
    // Establish two published revisions before the independent dense job.
    for (const [id, priority] of [[documentId,-12],[secondId,-11],[backgroundId,-10]]) {
      await invoke('index_enqueue', { documentId: id, priority })
    }
    await invoke('progress_save', { progress: { documentId, pageNo: 105, scrollRatio: 0,
      zoom: 1.5, mode: 'continuous', updatedAt: new Date().toISOString() } })
    await invoke('document_touch_opened', { id:documentId })
    await pause(false)
    // Wait for actual page extraction so the reader can exercise a job
    // boundary even if opening the dense file itself is non-interruptible.
    await wait('two published books', async () => {
      const status = await invoke('index_status')
      return status.current?.documentId === backgroundId && status.current.pageNo > 0 && status.documentsIndexed === 2
    }, 90000)
    await send('Page.enable', {})
    await send('Page.reload', { ignoreCache: true })
    await delay(180)
    await wait('home', () => evaluate('!!document.querySelector(".lg-lastread button")').catch(() => false))
    const script = await readFile(new URL('./webview-integration.js', import.meta.url), 'utf8')
    result.journey = await evaluate(script)
    result.bookmarks = (await invoke('bookmark_list',{documentId})).map(item => item.pageNo)
    result.savedPage = (await invoke('progress_get',{documentId}))?.pageNo
    assert.deepEqual(result.bookmarks,[1199])
    assert.equal(result.savedPage,1199)
    await send('Page.reload', { ignoreCache:true })
    await delay(170)
    await wait('resume', () => evaluate(
      'document.querySelector(".lg-page-capsule b")?.textContent === "1199" && !!document.querySelector(\'[data-page="1199"] canvas\')'
    ).catch(() => false))
    result.reloaded = true
    const index = await wait('complete index publication', async () => {
      const status = await invoke('index_status')
      if (status.documentsFailed) throw Error('Background job failed')
      return !status.running && !status.queued && status.documentsIndexed === 3 && status
    }, 120000)
    result.indexed = index.documentsIndexed
    const lines = (await Promise.all((await readdir(logs)).filter(name => name.startsWith('legere.log'))
      .map(name => load(join(logs,name))))).join('\n').split('\n')
    result.yields = lines.filter(line => line.includes('index.yield')).length
    const count = await invoke('search_global_count',{ params: { query:'BACKGROUND', mode:'phrase',
      documentLimit:20, documentOffset:0, hitsPerDocument:3 } })
    result.backgroundHits = count
    assert(await stopApp(), 'Normal shutdown failed')
    // Reuse only our own synthetic database after a complete process restart.
    await delay(700)
    app = launch()
    send = await connect()
    await wait('resume after process restart', () => evaluate(
      'document.querySelector(".lg-page-capsule b")?.textContent === "1199" && !!document.querySelector(\'[data-page="1199"] canvas\')'
    ).catch(() => false))
    result.restarted = true
    const restoredBookmark = (await invoke('bookmark_list',{documentId}))[0]
    assert.equal(restoredBookmark.pageNo,1199)
    assert.equal(restoredBookmark.note,'')
    assert.equal((await invoke('index_status')).documentsIndexed,3)
    console.log(JSON.stringify(result))
    await saveReport()
    assert(result.yields > 0 && result.journey.indexWhileReading)
    assert.deepEqual(count, { documents:1, pages:12000 })
  } else {
    const target = values.deep ? 11750 : sample.pages >= 900 ? 900 : 1
    const zoom = values.deep ? 4 : 1.5
    await invoke('progress_save', { progress: { documentId, pageNo: target, scrollRatio: 0, zoom,
      mode: values.mode, updatedAt: new Date().toISOString() } })
    await invoke('settings_set', { key: 'reader.lastDocumentId', value: String(documentId) })
    const probe = await readFile(new URL('./webview-probe.js', import.meta.url), 'utf8')
    await send('Page.enable', {})
    // Mixed/range page 900 is landscape. The dense 12k-page book is
    // portrait. Resolve geometry from the controlled input, not the viewer.
    const knownPage = /\/(raw|scan)-35mp\.pdf$/.test(sample.path) ? [1000,1400] :
      sample.path === 'extra/background-12000.pdf' ? [595,842] :
      sample.path === 'reader/poster.pdf' ? [8000,9000] :
      target === 900 ? [842,595] : undefined
    if (values.exercise) assert.equal(sample.path, values['volume-index']
      ? 'extra/plates-1200.pdf' : 'transport/range-1200.pdf')
    await send('Page.addScriptToEvaluateOnNewDocument', { source:
      'window.__target=' + target + ';window.__pageSize=' + JSON.stringify(knownPage) +
      ';window.__openScale=' + zoom + ';\n' + probe })
    if (values.exercise || values.observe) await startMonitor()
    if (values.indexing) {
      assert(backgroundId)
      await invoke('index_enqueue', { documentId: backgroundId, priority: -1 })
      await pause(false)
      const active = await wait('worker claim', async () => {
        const status = await invoke('index_status')
        return status.running && status
      })
      if (active.current) assert.equal(active.current.documentId, backgroundId)
      result.indexAtStart = { running: active.running, page: active.current?.pageNo }
    } else assert.equal((await invoke('index_status')).running, 0)
    await send('Page.reload', { ignoreCache: true })
    await delay(150)
    const opening = await observeOpen({ wait, evaluate, delay }).catch(async error => {
      console.error(await evaluate(`({ probe:window.__reading, page:document.querySelector('.lg-page-capsule')?.textContent,
        slotCount:document.querySelectorAll('.lg-page').length,
        slots:[...document.querySelectorAll('.lg-page canvas')].slice(0,10).map(c => [c.closest('.lg-page').dataset.page, c.getBoundingClientRect().toJSON()]),
        visibility:document.visibilityState, reader:document.querySelector('.lg-reader')?.getBoundingClientRect().toJSON() })`))
      throw error
    })
    Object.assign(result, opening)
    result.environment = await evaluate('({width:innerWidth,height:innerHeight,dpr:devicePixelRatio,ua:navigator.userAgent})')
    await delay(200)
    const lines = (await Promise.all((await readdir(logs)).filter(name => name.startsWith('legere.log'))
      .map(name => load(join(logs,name))))).join('\n').split('\n')
    result.protocol = lines.filter(line => line.includes('pdf:// 响应')).map(line => ({
      id: Number(line.match(/\brequest_id=(\d+)/)?.[1] ?? -1),
      rustUs: Number(line.match(/\belapsed_us=(\d+)/)?.[1]) || undefined,
      status: Number(line.match(/\bstatus=(\d+)/)?.[1]),
      bytes: Number(line.match(/\bbody_len=(\d+)/)?.[1]),
      peakHeld: Number(line.match(/\bpeak_held=(\d+)/)?.[1]) || undefined,
    }))
    assert(result.protocol.length > 0)
    result.bytes = result.protocol.reduce((sum, row) => sum + row.bytes, 0)
    if (values.audit) {
      const { inspectReader } = await import('./desktop-audit.mjs')
      const nativeTree = async () => {
        const script = fileURLToPath(new URL('./accessibility.ps1', import.meta.url))
        const labels = {page:'第 900 页',title:'DEEPANCHOR',previous:'上一页',next:'下一页'}
        const {stdout} = await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-File',script],
          {windowsHide:true,timeout:15000,env:{...process.env,LEGERE_TEST_PID:String(app.pid),
            LEGERE_TEST_EXE:exe,LEGERE_TEST_ROOT:root,LEGERE_TEST_LABELS:JSON.stringify(labels)}})
        return JSON.parse(stdout)
      }
      result.audit = await inspectReader({ send,evaluate,wait,nativeTree:values.uia ? nativeTree : undefined })
      // Simulate WebView reload losing the JS timer that owns a reader pause.
      // Only the manually chosen pause may outlive the outgoing document.
      await invoke('index_pause',{paused:true,source:'reader'})
      const before = await evaluate('performance.timeOrigin')
      await send('Page.reload',{ignoreCache:true})
      await wait('new application document', () => evaluate(
        'performance.timeOrigin !== ' + before + ' && document.readyState==="complete" && !!document.querySelector(".lg-shell")'
      ).catch(()=>false))
      const held = await invoke('index_status')
      await pause(false)
      const resumed = await invoke('index_status')
      result.pauseReload = { manual:held.manualPaused, held:held.paused, pausedAfterResume:resumed.paused }
    }
    if (values.plate) {
      const { inspectPlate } = await import('./desktop-audit.mjs')
      result.plate = await inspectPlate({send,evaluate})
    }
    if (/\/(raw|scan)-35mp\.pdf$/.test(sample.path)) {
      const { inspectScan } = await import('./desktop-audit.mjs')
      result.scan = await inspectScan({ send,evaluate })
      if (values.seams) {
        const { inspectSeams } = await import('./desktop-audit.mjs')
        result.seams = await inspectSeams({send,evaluate})
      }
    }
    if (values.indexing) {
      const active = await invoke('index_status')
      result.indexAtOpen = { running: active.running, page: active.current?.pageNo,
        same: active.current?.documentId === backgroundId }
    }
    if (values.exercise) {
      assert.equal(target, 900)
      const exercise = await readFile(new URL('./webview-exercise.js', import.meta.url), 'utf8')
      result.beforeGesture = await send('Runtime.getHeapUsage')
      result.exercise = await evaluate(exercise)
      result.afterGesture = await send('Runtime.getHeapUsage')
      const active = await invoke('index_status')
      result.indexAfterZoom = { paused: active.paused, running: active.running, page: active.current?.pageNo }
    }
    if (values.deep) {
      const { deepBook } = await import('./webview-deep.mjs')
      result.deep = await deepBook({evaluate,send,wait})
    }
    if (values.turns) {
      const turns = await readFile(new URL('./webview-turns.js', import.meta.url), 'utf8')
      if (values['turn-profile']) {
        await evaluate(await readFile(new URL('./turn-profile.js',import.meta.url),'utf8'))
      }
      result.beforeTurns = await send('Runtime.getHeapUsage')
      if (values['cpu-rate']) {
        // Isolate CPU pressure to this dedicated reader during inputs.
        // Opening, shutdown and OS scheduling remain untouched.
        result.cpuRate = Number(values['cpu-rate'])
        await send('Emulation.setCPUThrottlingRate',{rate:result.cpuRate})
      }
      try {
        const run = () => evaluate('window.__turnMode=' + JSON.stringify(values.turns) + ';\n' + turns)
        if (values['frame-trace']) {
          const { traceScroll } = await import('./frame-trace.mjs')
          Object.assign(result,await traceScroll({ send,connection,evaluate,run }))
        } else result.turns = await run()
      } finally {
        if (values['cpu-rate']) await send('Emulation.setCPUThrottlingRate',{rate:1})
      }
      result.afterTurns = await send('Runtime.getHeapUsage')
      if (values['turn-profile']) result.profile=await evaluate('window.__turnSummary()')
      const active = await invoke('index_status')
      result.indexAfterTurns = { paused: active.paused, running: active.running, page: active.current?.pageNo }
    }
    if (values.exercise || values.observe) {
      if (!values.exercise) result.afterOpen = await send('Runtime.getHeapUsage')
      await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{ key:'Escape' }))")
      await wait('back to home', () => evaluate('!document.querySelector(".lg-reader")'))
      await delay(2000)
      result.home = await evaluate('({ slots:document.querySelectorAll(".lg-page").length, canvases:document.querySelectorAll(".lg-page canvas").length })')
      result.savedPage = (await invoke('progress_get', { documentId }))?.pageNo
      const resumed = await invoke('index_status')
      result.indexAfterClose = { paused: resumed.paused, running: resumed.running, page: resumed.current?.pageNo }
      result.memory = memory.slice()
      result.afterHome = await send('Runtime.getHeapUsage')
      result.viewportAfter = await evaluate('[innerWidth,innerHeight,devicePixelRatio]')
    }
    await saveReport()
    console.log(JSON.stringify({ ...result, rectangles: undefined, memory: memory.length, protocol: result.protocol.length,
      transport: result.transport?.length,
      peakHeld: Math.max(...result.protocol.map(r => r.peakHeld ?? r.bytes)), layoutMs: result.layoutMs?.length }))
    checkOpenDeadline(result)
    if (values.seams) {
      assert(result.seams.sources===4 && result.seams.uncovered===0)
      assert.equal(result.seams.differences,0,'Screen pixels differ from the source rasters')
    }
    if (values.exercise || values.observe) {
      const { width,height,dpr } = result.environment
      assert.deepEqual(result.viewportAfter,[width,height,dpr],'Window size changed during the journey')
      assert.equal(result.home.slots, 0)
      assert.equal(result.home.canvases, 0)
      assert.equal(result.savedPage, result.turns?.final ?? (values.exercise ? 901 : values.deep ? 1 : target))
      assert(memory.length > 10 && memory.every(row => row.children > 1))
    }
    if (values.turns) {
      const t = result.turns
      assert.equal(t.start,900)
      assert.equal(t.framesMs.n,{rapid:100,repeat:400,scroll:240}[values.turns])
      assert(values.turns==='scroll'?t.final>900:t.final===1000)
      assert(t.settleMs>0 && t.gap<=1,'Last page not sharp and selectable')
      if (result.version !== '1.2.0') {
        assert(t.peakSlots<=(values.turns==='scroll'?6:1))
        assert(t.peakCacheBytes<=256*1024**2)
        assert(t.layoutMs.n>0 && t.layoutMs.p95<8)
        if (values['frame-trace']) {
          assert.equal(result.frameTrace.scriptMs.n,240)
          assert(result.frameTrace.scriptMs.p95<8,'Scroll frame script p95 is at least 8 ms')
        }
        assert(t.pagesCommitted>0 && t.maxCommitsPerPage>0)
        if (values.turns!=='scroll') checkTurns(t,{ diagnostic:!!values['turn-profile'] })
      }
    }
    if (values.exercise) {
      assert(result.exercise.exact && result.exercise.steps === 60)
      if (result.version !== '1.2.0') {
        assert.equal(result.exercise.blankFrames, 0)
        assert.equal(result.exercise.holeFrames, 0)
        assert.equal(result.exercise.next, true)
        assert(result.exercise.keyboardMs > 0 && result.exercise.drift <= 1 && result.exercise.panned)
        if (values.indexing) {
          assert.equal(result.indexAtOpen.same, true)
          assert.equal(result.indexAfterZoom.running, 1)
          assert.equal(result.indexAfterZoom.paused, true)
        }
        assert.equal(result.indexAfterClose.paused, !values.indexing)
      }
    }
    assert(result.exact, 'Visible page did not reach exact coverage')
    if (values.audit) assert.deepEqual(result.pauseReload,{manual:true,held:true,pausedAfterResume:false})
    if (result.version !== '1.2.0' && (target === 900 || values.deep)) {
      assert(result.selectable > 0, 'Missing target text layer')
      assert(result.session && result.measured && result.document, 'Missing application timings')
      assert.equal(result.firstPages[0],target)
      assert(result.firstPages.length <= 5, 'Too many early application page requests')
      assert(result.peakSlots <= 6, 'Unexpected retained pages on initial load')
    }
    if (result.version !== '1.2.0' && sample.bytes > 8 * 1024 ** 2) {
      assert(result.protocol.every(row => row.status === 206 && row.bytes <= 8 * 1024 ** 2), 'Unexpected full response')
      const native = new Map(result.protocol.map(r => [r.id,r.status]))
      assert.equal(native.size, result.protocol.length)
      assert.equal(result.transport.length, result.protocol.length)
      assert.equal(new Set(result.transport.map(r => r.id)).size, result.transport.length)
      assert(result.transport.every(row => native.get(row.id) === row.status && row.headers >= row.start))
    }
  }
}

try {
  await verify()
} catch (error) {
  console.error('Isolated run', root, await readdir(webview), error)
  process.exitCode = 1
} finally {
  lease?.close()
  const cleanExit = await stopApp()
  if (!cleanExit && !process.exitCode) { console.error('Ungraceful shutdown'); process.exitCode = 1 }
  for (const disposable of roots) await cleanup(disposable)
  if (wroteReport) await saveReport()
}
