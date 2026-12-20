// Paired, isolated trials of one change each against the archived reader 17.
// The only writable inputs to git apply are copies under a fresh scratch path.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { evidence } from '../../v13-archive.mjs'

const { values } = parseArgs({ options: {
  group: { type: 'string' }, subject: { type: 'string', default: '.tmp/rebuild/reader17' },
  samples: { type: 'string', default: '.tmp/rebuild/browser-pdfs' },
  browser: { type: 'string' }, dry: { type: 'boolean' },
} })
if (!['abc', 'ade'].includes(values.group)) throw Error('Choose --group abc or ade')
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../../..')
const scratch = join(root, '.tmp/rebuild')
const archived = JSON.parse(await readFile(evidence('results', 'browser-burst-' + values.group + '.json'), 'utf8'))
const abc = values.group === 'abc'
const key = abc ? 'viewport' : 'scheduler'
const edited = abc ? 'src/reader/viewport.ts' : 'src/render/scheduler.ts'
const samples = resolve(values.samples)
const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const data = {
  order: (abc ? 'ABCCBA' : 'ADEEDA').repeat(2), rates: [1, 3], dpr: 1.5, node: process.version, [key]: {},
  pdf: await hash(join(samples, 'reader/mixed-1200.pdf')), suite: 'turns,retirement', runs: [],
}
assert.equal(data.pdf, archived.pdf, 'Unexpected mixed PDF fixture')
await mkdir(scratch, { recursive: true })
const folder = await mkdtemp(join(scratch, 'browser-burst-' + values.group + '-'))
console.error('Checkpoints', basename(folder))

async function patch(target, name) {
  const prefix = relative(root, target).split(sep).join('/')
  assert.equal(dirname(target), folder)
  execFileSync('git', ['apply', '--no-index', '--unidiff-zero', '--directory=' + prefix, '-'], {
    cwd: root, input: await readFile(join(here, name + '.patch')), windowsHide: true,
  })
}
async function digest(dir, files, normalizeText = false) {
  const sha = createHash('sha256')
  for (const name of files) {
    const bytes = await readFile(join(dir, name))
    sha.update(name).update(normalizeText ? bytes.toString('utf8').replaceAll('\r\n', '\n') : bytes)
  }
  return sha.digest('hex')
}

const base = join(folder, 'A')
for (const file of ['src', 'public', 'fixtures', 'src-tauri/icons', 'src-tauri/tauri.conf.json', 'tsconfig.json', 'package.json']) {
  await cp(join(resolve(values.subject), file), join(base, file), { recursive: true })
}
const entries = await readdir(base, { recursive: true, withFileTypes: true })
const names = entries.filter(e => e.isFile()).map(e => relative(base, join(e.parentPath, e.name)).split(sep).join('/')).sort()
assert.equal(await digest(base, names), '5aea6437ba6f46a1b70b54b8630d1e3b4db9501b57ee136a78780b3a8108ba5e',
  'Expected the reader 17 archive from f094f0e, see the v1.3 browser report')
for (const letter of new Set(data.order)) {
  const target = join(folder, letter)
  if (letter !== 'A') {
    await cp(base, target, { recursive: true })
    await patch(target, letter)
  }
  data[key][letter] = await hash(join(target, edited))
}
assert.deepEqual(data[key], archived[key], 'Trial patch does not reproduce the measured candidate')

const runner = join(folder, 'runner')
await cp(dirname(here), runner, { recursive: true, filter: path => path !== here })
await cp(join(here, 'cpu.mjs'), join(runner, 'cpu.mjs'))
await patch(runner, 'cdp')
if (!abc) await patch(runner, 'measure-extractions')
const harness = await digest(runner, ['run.mjs', 'cpu.mjs', 'spec.jsx', 'driver.jsx', 'turns.mjs', 'audit.mjs',
  'dom.mjs', 'deep-resume.mjs', 'transport-server.mjs'], true)
assert.equal(harness, abc ? 'c760d85ca4ceb960e21bf37de0431eec97435dc5c1fe8dba8fe4dcc12e4bd9f0'
  : '7d921fbd1508466b8231529736e9075ff553bdbdacf97170b9842534ebc2d970', 'Unexpected trial harness')
await writeFile(join(folder, 'metadata.json'), JSON.stringify(data))
if (values.dry) {
  console.log(JSON.stringify(data))
  process.exit(0)
}

const expected = ['blocked-keyboard-navigation', 'rapid-close-while-painting', 'rapid-real-reverse', 'retire-turn-previews']
for (const rate of data.rates) {
  for (const variant of data.order) {
    const id = data.runs.length + 1
    const flags = [join(runner, 'run.mjs'), '--subject', join(folder, variant), '--cpu', String(rate),
      '--dpr', String(data.dpr), '--samples', samples, '--suite', data.suite]
    if (values.browser) flags.push('--browser', values.browser)
    const start = Date.now()
    const out = await promisify(execFile)(process.execPath, flags, {
      windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    }).catch(err => {
      if (!err.stdout || err.code !== 1) throw err
      return err
    })
    const run = { id, rate, variant, start: new Date(start).toISOString(), duration: Date.now() - start, ...JSON.parse(out.stdout) }
    await writeFile(join(folder, String(id).padStart(2, '0') + '.json'), JSON.stringify(run))
    data.runs.push(run)
    assert.equal(run.cpuRate, rate)
    assert.equal(run.dpr, data.dpr)
    assert.equal(run.suite, data.suite)
    assert.deepEqual([...run.results, ...run.failures].map(r => r.name).sort(), expected)
    console.error(id, variant, rate, 'passed', run.results.length, 'failed', run.failures.length)
    if (run.failures.length) process.exitCode = 1
  }
}
console.log(JSON.stringify(data))
