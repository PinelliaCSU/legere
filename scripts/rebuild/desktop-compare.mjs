// Run the exact same release journey for each letter. Do not discard old
// failures or turn a coarse/partially covered frame into a successful one.
import manifest from '../../package.json' with { type: 'json' }
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cpus } from 'node:os'
import { promisify, parseArgs } from 'node:util'
import { readFile, writeFile, mkdtemp, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'

const { values } = parseArgs({ options:{
  baseline: { type:'string', default:'.tmp/rebuild/v12.exe' },
  subject: { type:'string', default:'src-tauri/target/release/legere.exe' },
  samples: { type:'string', default:'.tmp/rebuild/browser-pdfs' },
  out: { type:'string', default:'.tmp/rebuild/desktop-compare.json' },
  rounds: { type:'string', default:'2' },
  scenario: { type:'string', default:'idle,indexing,single,compact,long,raw' },
  memory: { type:'boolean' },
  tuning: { type:'boolean' },
  'baseline-version': { type:'string' },
}})
const referenceVersion = values['baseline-version'] ?? (values.tuning ? '1.3.0' : '1.2.0')
assert(['1.2.0','1.3.0'].includes(referenceVersion))
assert(!values.tuning || referenceVersion==='1.3.0')
const run = promisify(execFile)
const script = fileURLToPath(new URL('desktop.mjs',import.meta.url))
const rounds = Number(values.rounds)
assert(Number.isSafeInteger(rounds) && rounds > 0)
const paths = { A:resolve(values.baseline), B:resolve(values.subject) }
assert.notEqual(paths.A, paths.B)
const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const releases = { A:await sha(paths.A), B:await sha(paths.B) }
function hostSample() {
  const cpu = cpus()
  const idle = cpu.reduce((t,c) => t + c.times.idle, 0)
  const total = cpu.flatMap(c => Object.values(c.times)).reduce((t,n) => t+n, 0)
  return { utc:new Date().toISOString(), idle, total }
}
const cases = {
  idle: ['--exercise'],
  indexing: ['--exercise','--indexing'],
  single: ['--file','reader/mixed-1200.pdf','--mode','single'],
  compact: ['--file','transport/compact-1200.pdf'],
  long: ['--file','extra/background-12000.pdf'],
  raw: ['--file','extra/raw-35mp.pdf'],
  volume: ['--file','extra/plates-1200.pdf'],
  platesRapid: ['--file','extra/plates-1200.pdf','--turns','rapid','--mode','single'],
  platesSlow: ['--file','extra/plates-1200.pdf','--turns','rapid','--mode','single','--cpu-rate','3'],
  platesRepeat: ['--file','extra/plates-1200.pdf','--turns','repeat','--mode','single'],
  platesRepeatSlow: ['--file','extra/plates-1200.pdf','--turns','repeat','--mode','single','--cpu-rate','3'],
  volumeIndex: ['--file','extra/plates-1200.pdf','--exercise','--indexing','--volume-index'],
  rapid: ['--turns','rapid','--mode','single'],
  rapidSlow: ['--turns','rapid','--mode','single','--cpu-rate','3'],
  repeat: ['--turns','repeat','--mode','single'],
  repeatSlow: ['--turns','repeat','--mode','single','--cpu-rate','3'],
  scroll: ['--turns','scroll'],
  scrollTrace: ['--turns','scroll','--frame-trace'],
  range: ['--file','transport/range-1200.pdf'],
  shelf: ['--shelf'],
}
const sampleFiles = JSON.parse(await readFile(join(values.samples,'manifest.json'),'utf8')).files
const out = {
  platform:process.platform, arch:process.arch, node:process.version,
  cpu:cpus()[0].model, releases, rounds, tuning: !!values.tuning,
  backgroundSha256:sampleFiles.find(f => f.path === 'extra/background-12000.pdf')?.sha256,
  measurements:[], summary:{},
}
const stats = values => {
  const v = values.filter(Number.isFinite).sort((a,b) => a-b)
  if (!v.length) return null
  const mid = Math.floor(v.length/2)
  return { n:v.length, median:+((v[mid]+v[Math.floor((v.length-1)/2)])/2).toFixed(3),
    p95:v[Math.ceil(v.length*.95)-1],max:v.at(-1) }
}
const selectors = {
  shellMs:r=>r.shelf?.shell,shelfMs:r=>r.shelf?.visible,shelfHeap:r=>r.shelf?.heap?.usedSize,
  firstMs:r=>r.first, selectableMs:r=>r.selectable, coveredMs:r=>r.covered, exactMs:r=>r.exact,
  bytes:r=>r.bytes, requests:r=>r.protocolCount, slots:r=>r.peakSlots, peakHeld:r=>r.peakHeld,
  hostPeak:r=>r.memoryStats?.host?.max, webViewPeak:r=>r.memoryStats?.webview?.max,
  hostHome:r=>r.memoryStats?.home?.hostBytes, webViewHome:r=>r.memoryStats?.home?.webViewBytes,
  blankFrames:r=>r.exercise?.blankFrames, holeFrames:r=>r.exercise?.holeFrames,
  anchorDrift:r=>r.exercise?.drift, settleMs:r=>r.exercise?.settleMs, keyboardMs:r=>r.exercise?.keyboardMs,
  nextMs:r=>r.exercise?.nextMs, frameP95:r=>r.exercise?.framesMs.p95, maxFrame:r=>r.exercise?.framesMs.max,
  turnFrameP95:r=>r.turns?.framesMs.p95, turnMax:r=>r.turns?.framesMs.max, turnBlank:r=>r.turns?.blank,
  turnSettle:r=>r.turns?.settleMs, turnLag:r=>r.turns?.lag, turnSlots:r=>r.turns?.peakSlots,
}
await mkdir('.tmp/rebuild',{recursive:true})
const raw = await mkdtemp('.tmp/rebuild/windows-')
const save = () => writeFile(values.out,JSON.stringify(out,null,2)+'\n')
for (const scenario of values.scenario.split(',')) {
  assert(Object.hasOwn(cases,scenario))
  if (cases[scenario].includes('--cpu-rate')) assert(values.tuning, 'CPU experiments require --tuning')
  for (const variant of 'ABBA'.repeat(rounds)) {
    const exe = paths[variant]
    assert.equal(await sha(exe),releases[variant],'Executable changed mid-run')
    const file = join(raw,String(out.measurements.length)+'.json')
    const start = hostSample()
    let pass = true, assertion
    try {
      const observe = values.tuning && !values.memory && !cases[scenario].includes('--turns') ? [] : ['--observe']
      await run(process.execPath,[script,'--samples',values.samples,'--exe',exe,...cases[scenario],...observe,'--out',file],
        { windowsHide:true, maxBuffer:1024*1024 })
    } catch (err) {
      pass = false
      // Individual tests intentionally fail if the legacy viewer shows holes.
      // A launch/driver failure, by contrast, invalidates the comparison.
      if (err.code !== 1 || !err.stderr?.includes('AssertionError')) throw err
      assertion = err.stderr.match(/AssertionError \[ERR_ASSERTION\]: ([^\r\n]+)/)?.[1] ?? 'Assertion error'
      if (variant === 'B') console.error(err.stderr)
    }
    const result = JSON.parse(await readFile(file,'utf8'))
    assert.deepEqual(result.programs,[releases[variant]],'Different executable started for this observation')
    if (scenario==='scrollTrace') {
      assert.equal(result.frameTrace?.frames?.length,240,'Incomplete scroll timeline')
      assert.equal(result.frameTrace.scriptMs.n,240)
    }
    const end = hostSample()
    const host = { startUtc:start.utc, endUtc:end.utc,
      busyPercent:Math.round((1-(end.idle-start.idle)/(end.total-start.total))*1000)/10 }
    assert.equal(result.version,variant === 'A' ? referenceVersion : manifest.version)
    assert(result.isolated)
    if (result.viewportAfter) {
      const { width,height,dpr } = result.environment
      assert.deepEqual(result.viewportAfter,[width,height,dpr],'Window changed during measurement')
    }
    if (out.environment) assert.deepEqual(result.environment,out.environment)
    else out.environment = result.environment
    const { protocol, rectangles, layoutMs, memory, environment, ...record } = result
    record.protocolCount = protocol.length
    if (result.version === '1.3.0' || result.version === manifest.version) {
      record.rustUs = stats(protocol.map(p=>p.rustUs))
      const byId = new Map(protocol.map(p => [p.id,p]))
      for (const r of record.transport) {
        const p = byId.get(r.id)
        if (p) Object.assign(r,{ bytes:p.bytes, rustUs:p.rustUs })
      }
    }
    record.responses = {}
    for (const r of protocol) {
      const key = String(r.status)+'/'+r.bytes
      record.responses[key] = (record.responses[key] ?? 0) + 1
    }
    record.peakHeld = Math.max(...protocol.map(p => p.peakHeld ?? p.bytes))
    if (record.version === '1.2.0') record.peakHeldLowerBound = protocol.length > 1
    record.openLayoutMs = stats(layoutMs)
    if (memory?.length) {
      record.memoryStats = { host:stats(memory.map(m=>m.hostBytes)), webview:stats(memory.map(m=>m.webViewBytes)),
        start:memory[0],home:memory.at(-1),sampleCount:memory.length,minChildren:Math.min(...memory.map(m=>m.children)) }
    }
    out.measurements.push({scenario,variant,pass,assertion,host,...record})
    console.log(scenario,variant,pass?'ok':'failed',record.first,record.bytes,record.exercise?.framesMs?.p95 ?? '')
    await save()
  }
  out.summary[scenario] = {}
  for (const variant of 'AB') {
    const runs = out.measurements.filter(r => r.variant === variant && r.scenario === scenario)
    out.summary[scenario][variant] = {
      n:runs.length, failures:runs.filter(r => !r.pass).length,
      deadlineMisses:runs.filter(r=>r.openDeadlineMiss).length,
      lateFirstFrames:runs.filter(r=>r.openDeadlineMiss && !r.deadline.first).length,
      ...Object.fromEntries(Object.entries(selectors).map(([key,fn])=>[key,stats(runs.map(fn))]).filter(([,s])=>s)),
    }
  }
  await save()
}
for (const letter of 'AB') assert.equal(await sha(paths[letter]),releases[letter],'Executable changed after run')
if (out.measurements.some(m => (m.variant === 'B' || values.tuning) && !m.pass)) process.exitCode = 1
