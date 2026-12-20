// Reproduce the release checks and paired reader ABBA without touching the published reports.
// Use one new run name for each independent experiment. All intermediate reports stay under .tmp.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { browserDigest, browserInputs } from '../browser-inputs.mjs'
import { evidence } from '../v13-archive.mjs'

const { values } = parseArgs({ options: {
  step: { type: 'string' }, run: { type: 'string' }, browser: { type: 'string' },
  revision: { type: 'string', default: '25' },
  subject: { type: 'string', default: '.' }, baseline: { type: 'string', default: '.tmp/rebuild/base' },
  samples: { type: 'string', default: '.tmp/rebuild/browser-pdfs' }, large: { type: 'string' },
} })
assert.ok(['checks', 'abba', 'summary'].includes(values.step), 'Choose --step checks, abba or summary')
assert.match(values.run ?? '', /^[a-zA-Z0-9_-]+$/, 'Choose a fresh --run name')
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const published = evidence('results')
const version = values.revision
assert(['18','20','21','22','23','24','25'].includes(version))
const folder = join(root, '.tmp/rebuild/browser-' + version + '-' + values.run)
const subject = join(folder, 'subject')
const scales = [1, 1.25, 1.5, 2]
const paired = [1, 1.5]
const added = {
  checks: ['jump-input-ime-and-focus', 'unmeasured-jump-origin', 'text-layer-recovery',
    'directory-return', 'directory-clamp-and-late-reply', 'index-standby-takeover'],
  scan: ['predict-burst-budget'], turns: [],
}
const scaleId = dpr => String(dpr).replace('.', '')
const runPath = (group, dpr) => join(folder, group + '-' + scaleId(dpr) + '.json')
const abba = dpr => 'browser-abba-dpr' + scaleId(dpr)
const parse = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
const previousPath = name => {
  const saved = join(published, name + '-17.json')
  return existsSync(saved) ? saved : join(published, name + '.json')
}
const inputs = {}
const reference = {}
for (const group of Object.keys(added)) {
  const before = inputs[group] = await parse(previousPath('browser-' + group))
  const row = group === 'checks' ? before : before.snapshots.find(s => s.version === '17')
  assert.deepEqual(row.reports.map(r => r.dpr), scales)
  reference[group] = row.reports
}
assert.deepEqual(reference.checks.map(r => r.results.length), [107, 105, 105, 105])

async function fingerprint() {
  return { version, node: process.version, inputsSha256: await browserDigest(subject) }
}
const samplesFor = group => resolve(group === 'scan' ? values.large ?? values.samples : values.samples)
async function checkFixtures(group) {
  for (const file of inputs[group].fixtures) {
    const bytes = await readFile(join(samplesFor(group), file.path))
    assert.equal(bytes.length, file.bytes, file.path)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, file.path)
  }
}
async function measure(group, dpr, script, args) {
  const path = runPath(group, dpr)
  assert.ok(!existsSync(path), 'Refusing to overwrite a previous observation')
  const flags = [join(here, script), '--subject', subject, '--samples', samplesFor(group), '--dpr', String(dpr), ...args]
  if (values.browser) flags.push('--browser', values.browser)
  const start = Date.now()
  const result = await promisify(execFile)(process.execPath, flags, { cwd: root, windowsHide: true, maxBuffer: 32 * 1024 ** 2 })
    .catch(error => {
      if (error.code === 1 && error.stdout) return error
      throw error
    })
  await writeFile(path, result.stdout, { flag: 'wx' })
  console.error(group, dpr, Date.now() - start, 'ms', result.code ? 'failed' : 'finished')
  if (result.stderr) console.error(result.stderr.trim())
  if (result.code) process.exitCode = 1
}

// Preserve all bytes of the earlier scan/turn observations and their ancillary failure records.
async function serialize(name, report) {
  if (!report.snapshots) return JSON.stringify(report, null, 2) + '\n'
  const raw = await readFile(previousPath(name), 'utf8')
  const start = raw.indexOf('"snapshots": [')
  const end = raw.indexOf('\n  ]', start)
  const existing = raw.indexOf('      "version": "' + version + '"', start)
  const cut = existing === -1 ? end : raw.lastIndexOf(',\n    {', existing)
  assert.ok(start >= 0 && cut > start && end >= cut)
  const snapshot = JSON.stringify(report.snapshots.at(-1), null, 2).replace(/^/gm, '    ')
  const body = raw.slice(0, cut).trimEnd() + ',\n' + snapshot + raw.slice(end)
  assert.deepEqual(JSON.parse(body), report)
  return body
}

const metaPath = join(folder, 'metadata.json')
if (values.step === 'checks') {
  await mkdir(dirname(folder), { recursive: true })
  await mkdir(folder)
  for (const path of browserInputs) {
    await cp(join(resolve(values.subject), path), join(subject, path), { recursive: true })
  }
  await writeFile(metaPath, JSON.stringify(await fingerprint()), { flag: 'wx' })
  for (const group of Object.keys(added)) await checkFixtures(group)
  for (const [group, rows] of Object.entries(reference)) {
    for (const { dpr, suite } of rows) await measure(group, dpr, 'run.mjs', ['--suite', suite])
  }
}
const meta = await parse(metaPath)
if (values.step !== 'summary') assert.deepEqual(await fingerprint(), meta, 'Changed input tree or runtime')
const bundle = {}
let browser
for (const [group, rows] of Object.entries(reference)) {
  const reports = []
  for (const row of rows) {
    const report = await parse(runPath(group, row.dpr))
    browser ??= report.browser
    assert.equal(report.browser, browser)
    assert.equal(report.suite, row.suite)
    assert.equal(report.dpr, row.dpr)
    assert.deepEqual(report.failures, [])
    if (group === 'checks') assert.equal(report.stressFixture, true)
    const required = [...row.results.map(r => r.name), ...added[group]]
    const observed = report.results.map(r => r.name)
    assert.equal(new Set(observed).size, observed.length)
    assert.deepEqual(observed.sort(), required.sort(), group + ' DPR ' + row.dpr)
    reports.push(report)
  }
  console.log(group, reports.map(r => r.results.length).join(' + '), '=', reports.flatMap(r => r.results).length)
  const original = inputs[group]
  if (group === 'checks') bundle['browser-checks'] = { ...original, ...meta, reports }
  else {
    const older = original.snapshots.filter(s => +s.version < +version)
    assert.deepEqual(older.map(s => s.version),
      ['14', '15', '16', '17', '18', '20', '21', '24'].filter(v => +v < +version))
    bundle['browser-' + group] = { ...original, snapshots: [...older, { ...meta, reports }] }
  }
}
if (values.step === 'checks') process.exit(process.exitCode ?? 0)

// This probe has its own red/green pair, independent of the 514 standard
// cases. Rebuild green from the same frozen source as the paired timings.
if (+version >= 24) {
  const old = await parse(join(published,'late-geometry-21.json'))
  const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex')
  const driverSha256 = await sha(join(here,'late-geometry.mjs'))
  assert.equal(driverSha256,old.driverSha256)
  const reports = []
  const suite = 'late-geometry,zoom-target'
  for (const dpr of scales) {
    if (values.step === 'abba') await measure('late',dpr,'run.mjs',['--suite',suite])
    const report = await parse(runPath('late',dpr))
    assert.equal(report.browser,browser)
    assert.equal(report.dpr,dpr)
    assert.equal(report.suite,suite)
    assert.deepEqual(report.failures,[])
    const reference = old.green.reports.find(r=>r.dpr===dpr)
    assert.deepEqual(report.results.map(r=>r.name).sort(),reference.results.map(r=>r.name).sort())
    assert.equal(report.results.length,7)
    reports.push(report)
  }
  const green = {version:+version,viewportSha256:await sha(join(subject,'src/reader/viewport.ts')),reports}
  bundle['late-geometry'] = {driverSha256,red:old.red,green}
  console.log('Late geometry:',reports.length*7)
}

if (values.step === 'abba') {
  await checkFixtures('checks')
  for (const dpr of paired) {
    await measure('abba', dpr, 'compare.mjs', ['--baseline', resolve(values.baseline), '--rounds', '2'])
  }
  assert.deepEqual(await fingerprint(), meta, 'Changed input tree or runtime')
}
let identity
for (const dpr of paired) {
  const comparison = await parse(runPath('abba', dpr))
  const { format, suite, fixtures, observations, sequence, node, sourceHashes, tools } = comparison
  assert.equal(format, 2)
  assert.equal(suite, 'reader')
  assert.equal(node, meta.node)
  assert.notEqual(sourceHashes.A, sourceHashes.B)
  assert.equal(sequence, 'ABBAABBA')
  assert.equal(observations.map(r => r.variant).join(''), sequence)
  identity ??= { fixtures, sourceHashes, tools }
  assert.deepEqual({ fixtures, sourceHashes, tools }, identity)
  const old = await parse(previousPath(abba(dpr)))
  assert.deepEqual(fixtures, old.fixtures)
  const expected = old.observations[0].records.map(t => t.name).sort()
  assert.equal(expected.length, 13)
  for (const row of observations) {
    assert.equal(row.browser, browser)
    assert.equal(row.dpr, dpr)
    assert.deepEqual(row.records.map(t => t.name).sort(), expected)
    if (row.variant === 'B') assert.deepEqual(row.records.filter(t => t.error), [])
  }
  for (const variant of ['A', 'B']) {
    const records = observations.filter(r => r.variant === variant).flatMap(r => r.records)
    console.log('DPR', dpr, variant, records.filter(t => !t.error).length, '/', records.length)
  }
  bundle[abba(dpr)] = { ...comparison, version }
}

if (process.exitCode) throw Error('A runner failed, inspect the raw reports')
const ready = join(folder, 'ready')
if (values.step === 'abba') await mkdir(ready)
for (const name of ['browser-checks', ...paired.map(abba)]) {
  const path = join(ready, name + '-17.json')
  const bytes = await readFile(previousPath(name))
  if (values.step === 'abba') await writeFile(path, bytes, { flag: 'wx' })
  assert.deepEqual(await readFile(path), bytes)
}
for (const [name, report] of Object.entries(bundle)) {
  const path = join(ready, name + '.json')
  const body = await serialize(name, report)
  assert.doesNotMatch(body, /[A-Z]:[\\/]+(?:Users|Documents and Settings)[\\/]|DevToolsActivePort|webSocketDebuggerUrl|\/home\/[^/]+\//i, name)
  if (values.step === 'abba') await writeFile(path, body, { flag: 'wx' })
  assert.deepEqual(await parse(path), report)
}
console.log('Verified bundle:', ready)
