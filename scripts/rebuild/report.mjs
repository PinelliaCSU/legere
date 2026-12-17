// Recreate a standalone report with only the numeric observations used on
// screen. It works from file:// without a web server, telemetry or external JS.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { windowsTables } from './windows-tables.mjs'
import { retentionTables } from './retention-tables.mjs'

const raw = new URL('../../docs/rebuild/results/',import.meta.url)
const names = ['windows-final','windows-volume','windows-turns','windows-volume-index','windows-trace',
  'windows-natural-60','windows-retention-60','windows-plates-60']
const cases = {
  indexing:'后台索引与缩放',idle:'暂停索引与缩放',volume:'526 MiB 图文书',
  volumeIndex:'526 MiB 图文书与后台索引',long:'12,000 页文献',
  raw:'35 MP 未压缩扫描图',single:'混排单页模式',compact:'集中页树',
  rapid:'每帧翻一页',repeat:'每四帧翻一页',scroll:'连续滚动',scrollTrace:'连续滚动的主线程诊断',
}
const mb = b=> Number.isFinite(b)? b/1048576 : null
const metrics = [
  ['首块','ms',r=>r.first],['精绘','ms',r=>r.exact],['文字出现','ms',r=>r.selectable],
  ['开书响应体','MiB',r=>mb(r.bytes)],['主程序峰值','MiB',r=>mb(r.memoryStats.host.max)],
  ['WebView2 峰值','MiB',r=>mb(r.memoryStats.webview.max)],
  ['帧间隔 p95','ms',r=>(r.turns??r.exercise)?.framesMs.p95],
  ['帧内脚本 p95','ms',r=>r.frameTrace?.scriptMs.p95],
  ['帧内脚本最慢','ms',r=>r.frameTrace?.scriptMs.max,'max'],
  ['最慢帧','ms',r=>(r.turns??r.exercise)?.framesMs.max,'max'],
  ['无图帧','帧',r=>r.turns?.blank??r.exercise?.blankFrames,'sum'],
  ['当前页无图','帧',r=>r.turns?.currentBlank,'sum'],
  ['停手到精绘','ms',r=>(r.turns??r.exercise)?.settleMs],
  ['锚点偏移','px',r=>r.exercise?.drift,'max'],
]
function failure(r) {
  if (r.pass) return ''
  if (r.openDeadlineMiss) return '开书超时'
  if (r.assertion==='Visible page did not reach exact coverage') return '精绘覆盖不足'
  if (r.assertion==='Last page not sharp and selectable') return '末页未通过画质及选字检查'
  throw Error('Unclassified failure: '+r.scenario)
}
function summarize(rows) {
  const activity = rows[0].exercise??rows[0].turns
  const frames = activity?.framesMs.n
  const byRun = rows.map(r=>[r.variant,r.host.busyPercent,failure(r)])
  const values = metrics.map(([label,unit,pick,op])=>({label,unit,op:op??'median',series:rows.map(pick)}))
    .filter(m=>m.series.some(Number.isFinite))
  return { frames,byRun,values }
}
function retention({soak}) {
  const {runs,rest,collected}=soak
  return { rounds:runs.map(r=>[mb(r.home.working.webViewBytes),mb(r.home.working.hostBytes),
    mb(r.home.usedSize),r.trip.blank,r.trip.framesMs.n,r.trip.settleMs,mb(r.trip.peakCacheBytes)]),
    sampled:collected.page.sampled,retained:collected.page.retained,
    atRest:mb(rest.working.webViewBytes),afterGc:mb(collected.working.webViewBytes) }
}
export async function reportPage() {
  const data = await Promise.all(names.map(async key=>JSON.parse(await readFile(new URL(key+'.json',raw),'utf8'))))
  const opening = data.slice(0,5)
  const memory = data.slice(5)
  windowsTables(...opening)
  for (const group of opening) {
    assert.deepEqual(group.releases,opening[0].releases)
    assert.deepEqual(group.environment,opening[0].environment)
  }
  retentionTables(memory)
  const all = opening.flatMap(s=>s.measurements)
  const trials = Object.entries(cases).map(([id,label])=>{
    const rows = all.filter(r=>r.scenario===id)
    assert.equal(rows.map(r=>r.variant).join(''),'ABBAABBA')
    return { id,label,...summarize(rows) }
  })
  const {width,height,dpr} = opening[0].environment
  const report = {trials,memory:memory.map(retention),releases:opening[0].releases,width,height,dpr}
  const source = await readFile(new URL('report-template.html',import.meta.url),'utf8')
  assert.equal(source.split('__REPORT__').length,2)
  return source.replace('__REPORT__',()=>JSON.stringify(report).replaceAll('<','\\u003c'))
}
if (import.meta.main) process.stdout.write(await reportPage())
