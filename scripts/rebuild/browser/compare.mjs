// One fresh Chromium profile per observation. Use the same runner and fixtures
// for both source trees. Preserve every failure, including the baseline's.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { cpus } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const { values } = parseArgs({ options: {
  baseline: { type: 'string', default: '.tmp/rebuild/base' },
  subject: { type: 'string', default: '.' },
  rounds: { type: 'string', default: '2' },
  suite: { type: 'string', default: 'reader' },
  samples: { type: 'string', default: '.tmp/rebuild/browser-pdfs' },
  browser: { type: 'string' },
  dpr: { type: 'string', default: '1' },
} })
const rounds = Number(values.rounds)
if (!Number.isSafeInteger(rounds) || rounds <= 0) throw Error('Expected a positive number of ABBA rounds')
if (!['reader', 'frequent','dense'].includes(values.suite)) throw Error('Choose --suite reader, frequent or dense')
const frequent = values.suite === 'frequent'
const dense = values.suite === 'dense'
const suite = frequent || dense ? values.suite : 'mixed,find,perf,slow,continuous'
const run = promisify(execFile)
const script = fileURLToPath(new URL('run.mjs', import.meta.url))
const sha = data => createHash('sha256').update(data).digest('hex')
const roots = { A: resolve(values.baseline), B: resolve(values.subject) }
if (roots.A === roots.B) throw Error('Choose separate A and B sources')
async function fingerprint(root) {
  const src = join(root, 'src')
  const digest = createHash('sha256')
  const names = (await readdir(src, { recursive: true })).map(n => n.replaceAll('\\', '/')).sort()
  for (const name of names) {
    if (!/^(reader|pdf-engine|render|styles|core|theme|settings)\/.+\.(ts|tsx|css)$/.test(name)
        || name.includes('.test.')) continue
    digest.update(name).update(await readFile(join(src, name)))
  }
  return digest.digest('hex')
}
const sourceHashes = { A: await fingerprint(roots.A), B: await fingerprint(roots.B) }
const tools = {}
for (const name of ['vite', 'react', 'react-dom', 'pdfjs-dist']) {
  const manifest = new URL('../../../node_modules/' + name + '/package.json', import.meta.url)
  tools[name] = JSON.parse(await readFile(manifest, 'utf8')).version
}
const manifest = JSON.parse(await readFile(join(values.samples, 'manifest.json'), 'utf8'))
const fixtures = {}
for (const file of manifest.files.filter(f => frequent ? f.path === 'extra/background-12000.pdf' : f.path.startsWith('reader/'))) {
  const sum = sha(await readFile(join(values.samples, file.path)))
  if (sum !== file.sha256) throw Error('Fixture hash mismatch ' + file.path)
  fixtures[file.path] = sum
}
if (frequent && !fixtures['extra/background-12000.pdf']) throw Error('Generate the stress fixture with --stress')
const observations = []
function sampleHost() {
  let idle = 0, total = 0
  for (const cpu of cpus()) {
    idle += cpu.times.idle
    total += Object.values(cpu.times).reduce((a, n) => a + n, 0)
  }
  return { time: new Date().toISOString(), idle, total }
}
for (const variant of 'ABBA'.repeat(rounds)) {
  const checkSources = async () => {
    if (await fingerprint(roots[variant]) !== sourceHashes[variant]) throw Error('Source changed during benchmark ' + variant)
  }
  await checkSources()
  const flags = [script, '--subject', roots[variant], '--suite', suite,
    '--samples', values.samples, '--dpr', values.dpr]
  if (values.browser) flags.push('--browser', values.browser)
  const before = sampleHost()
  const { stdout, code } = await run(process.execPath, flags, { windowsHide: true }).catch(error => {
    if (error.code === 1 && error.stdout) return error
    throw error
  })
  const after = sampleHost()
  const host = { startUtc: before.time, endUtc: after.time,
    busyPercent: Math.round((1 - (after.idle - before.idle) / (after.total - before.total)) * 1000) / 10 }
  await checkSources()
  const { results, failures, browser, dpr } = JSON.parse(stdout)
  if (!results.length && !failures.length) throw Error('Empty observation')
  const records = [...results, ...failures]
  // The old dense implementation draws the correct marks but needs one
  // DOM box per occurrence. Preserve every failure and reject any other
  // reason, including an exception before the coordinate checks finish.
  const oldDense = dense && variant==='A' && failures.length===4 &&
    failures[0].matches===40000 && failures[0].nodes===40000 &&
    failures[0].error==='40,000 hits retained 40000 highlight nodes' &&
    failures.slice(1).every(r=>r.error==='No compact passive geometry for ordinary lines on mixed page')
  if ((!results.length && !oldDense) || (dense && failures.length && !oldDense) ||
      records.some(record => !record.name) || dpr !== Number(values.dpr) ||
      records.length !== (frequent ? 1 : dense ? 4 : 13)) {
    console.error('Invalid browser run', variant, failures[0]?.error)
    process.exitCode = 1
  }
  if (variant === 'B' && (code || failures.length)) process.exitCode = 1
  console.error(variant, observations.length + 1, 'passed', results.length, 'failed', failures.length)
  observations.push({ variant, browser, dpr, host, records })
}
console.log(JSON.stringify({ format: 2, suite: values.suite, sourceHashes, fixtures, node: process.version, tools,
  cpu: cpus()[0]?.model, platform: process.platform, arch: process.arch,
  viewport: [1000, 640], sequence: 'ABBA'.repeat(rounds), observations }, null, 2))
