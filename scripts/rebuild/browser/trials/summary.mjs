// Verify each observation and report every frame, including slow and blank frames.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'

const sum = values => values.reduce((a, b) => a + b, 0)
function median(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  const i = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[i] : +((sorted[i - 1] + sorted[i]) / 2).toFixed(2)
}
const files = process.argv.slice(2)
if (!files.length) throw Error('Pass one or more browser-burst-*.json files')
for (const file of files) {
  const data = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  const { rates, order, runs, interrupted } = data
  assert.ok(['ABCCBAABCCBA', 'ADEEDAADEEDA'].includes(order))
  assert.deepEqual(rates, [1, 3])
  assert.equal(data.dpr, 1.5)
  assert.equal(data.suite, 'turns,retirement')
  assert.equal(runs.length, interrupted ? 10 : rates.length * order.length)
  const fields = ['blank', 'partial', 'preview', 'exact']
  for (const [i, run] of runs.entries()) {
    assert.equal(run.id, i + 1)
    assert.equal(run.rate, rates[Math.floor(i / order.length)])
    assert.equal(run.variant, order[i % order.length])
    assert.equal(run.cpuRate, run.rate)
    assert.equal(run.dpr, data.dpr)
    assert.equal(run.suite, data.suite)
    assert.deepEqual(run.failures, [])
    assert.deepEqual(run.results.map(r => r.name), [
      'rapid-real-reverse', 'rapid-close-while-painting', 'blocked-keyboard-navigation', 'retire-turn-previews',
    ])
    const [{ turns: t, selectionMs }, { blocked }, { measurements: m }, { previews: p }] = run.results
    assert.deepEqual(t.legs.map(l => l.steps), [60, -30, 30])
    for (const leg of t.legs) assert.equal(sum(fields.map(k => leg[k])), Math.abs(leg.steps))
    for (const k of fields) assert.equal(sum(t.legs.map(l => l[k])), t[k])
    assert.equal(t.cadence.n, 120)
    assert.equal(t.wrong, 0)
    assert.equal(t.late, 0)
    assert.ok(t.finalTiles > 0 && t.finalMs > 0 && selectionMs > 0)
    if (data.scheduler) assert.ok(t.copiedMs >= t.finalMs && t.extracts > 0)
    assert.ok(blocked > 0)
    assert.ok(m.labels === 100 && m.peak <= 5 && m.pending === 0)
    assert.ok(p.detached && p.afterJump === 0 && p.afterClose === 0)
  }
  console.log(basename(file), interrupted ? 'interrupted' : 'complete', runs.length * 4, 'checks')
  console.log('| CPU | variant | n | blank | partial | p95 ms | max ms | >25 ms | renders | extracts | final ms | max final ms | selected ms | preview B |')
  for (const rate of rates) for (const variant of new Set(order)) {
    const rows = runs.filter(r => r.rate === rate && r.variant === variant)
    if (!rows.length) continue
    const ts = rows.map(r => r.results[0].turns)
    const med = key => median(ts.map(t => t[key]))
    const vals = [rate, variant, rows.length, sum(ts.map(t => t.blank)), sum(ts.map(t => t.partial)),
      median(ts.map(t => t.cadence.p95)), Math.max(...ts.map(t => t.cadence.max)), sum(ts.map(t => t.cadence.over25)),
      med('renders'), data.scheduler ? med('extracts') : '–', med('finalMs'), Math.max(...ts.map(t => t.finalMs)),
      data.scheduler ? med('copiedMs') : '–', Math.max(...rows.map(r => r.results[3].previews.retainedPeak))]
    console.log('| ' + vals.join(' | ') + ' |')
  }
}
