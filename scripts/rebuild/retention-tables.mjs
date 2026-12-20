// Summarize the three independent Windows runs without treating forced GC
// samples as representative of normal user interactions.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { evidence } from './v13-archive.mjs'

const modes = ['natural','retention','plates']
const label = ['混排，自然','混排，诊断','图文，诊断']
const fmt = n => n.toLocaleString('en-US',{ maximumFractionDigits:2 })
const mb = bytes => fmt(bytes / 1024**2)
function median(values) {
  assert(values.length && values.every(Number.isFinite))
  const a = values.toSorted((a,b)=>a-b)
  return (a[Math.floor(a.length/2)] + a[Math.floor((a.length-1)/2)])/2
}

export function retentionTables(reports) {
  assert.equal(reports.length,3)
  const result = []
  const para = line=>result.push(line,'')
  const row = items=>result.push('| '+items.join(' | ')+' |')
  const head = names=>{ row(names); row(names.map((_,i)=>i?'---:':'---')) }
  const data = reports.map((r,i)=>{
    assert.equal(r.sample,i===2?'extra/plates-1200.pdf':'transport/range-1200.pdf')
    assert.equal(r.soak.runs.length,60)
    assert.equal(r.soak.checkpoints?.length??0,i===0?0:6)
    return { ...r.soak, name:label[i] }
  })
  para('# 重复开关文献和翻页，三组共 180 轮')
  para('三组各用一个独立的全新进程。每组在同一个 WebView 内开关 60 轮，每轮翻 100 页。前两组为 1,200 页分散页树文献，第三组为 1,200 页、526 MiB 的图文书。第一组只在测量结束后请求一次垃圾回收，另两组每十轮额外请求一次。单位为 MiB、ms。详见[测量口径](retention.md)。')
  para('原始结果见'+modes.map((k,i)=>'['+label[i]+'](results/windows-'+k+'-60.json)').join('、')+'。')
  para('## 回到主页后的工作集')
  para('各十轮回到主页后约 1.6 秒读数的中位数，均在本轮主动回收之前。末两列为该十轮最高值。')
  head(['组别','轮次','主程序','WebView2','JS 堆','打开并可选字','主机繁忙 %','主程序最高','WebView2 最高'])
  for (const {name,runs} of data) {
    for (let i=0;i<60;i+=10) {
      const slice = runs.slice(i,i+10)
      const mid = fn=>median(slice.map(fn))
      row([name,(i+1)+'–'+(i+10),mb(mid(r=>r.home.working.hostBytes)),
        mb(mid(r=>r.home.working.webViewBytes)),mb(mid(r=>r.home.usedSize)),fmt(mid(r=>r.readyMs)),
        fmt(mid(r=>r.busyPercent)),mb(Math.max(...slice.map(r=>r.peakHost))),mb(Math.max(...slice.map(r=>r.peakWebview)))])
    }
  }
  result.push('')
  para('## 翻页与最终画质')
  para('每行 30 轮。无图与页码滞后按总帧数统计，帧间隔 p50、p95 分别取每轮对应分位数的中位数。停手时间从最后一次按键起算，末页必须在连续两帧同时满足画质与文字检查。')
  head(['组别','按键间隔','无图 / 帧数','最差轮无图','页码滞后','帧 p50','帧 p95','最慢帧','停手中位','最慢停手','峰值缓存'])
  for (const {name,runs} of data) for (const mode of ['rapid','repeat']) {
    const trips=runs.map(r=>r.trip).filter(t=>t.mode===mode)
    assert.equal(trips.length,30)
    const total = fn=>fmt(trips.reduce((n,t)=>n+fn(t),0))
    const peak = fn=>Math.max(...trips.map(fn))
    row([name,mode==='rapid'?'一帧':'四帧',total(t=>t.blank)+' / '+total(t=>t.framesMs.n),
      peak(t=>t.blank),total(t=>t.lag),fmt(median(trips.map(t=>t.framesMs.p50))),fmt(median(trips.map(t=>t.framesMs.p95))),
      fmt(peak(t=>t.framesMs.max)),fmt(median(trips.map(t=>t.settleMs))),fmt(peak(t=>t.settleMs)),mb(peak(t=>t.peakCacheBytes))])
  }
  result.push('')
  if (data.some(d=>d.runs.some(r=>r.trip.finalProof))) {
    para('## 输入期间的中间页')
    para('第 901–999 页中，同一页既有画布提交，又在输入期间至少一次采到视口中的有效画布，才计入本轮页数。每档 30 轮，另列最后一页的画质、文字层与进度回读。')
    head(['组别','按键间隔','每轮最少页数','中位页数','最多页数','连续两帧确认','进度 1,000'])
    for (const {name,runs} of data) for (const mode of ['rapid','repeat']) {
      const group = runs.filter(r=>r.trip.mode===mode)
      const shown = group.map(r=>r.trip.shownAndCommitted)
      row([name,mode==='rapid'?'一帧':'四帧',Math.min(...shown),fmt(median(shown)),Math.max(...shown),
        group.filter(r=>r.trip.finalProof.consecutive===2 && !r.trip.finalProof.stale && r.trip.finalProof.textMatched).length,
        group.filter(r=>r.savedPage===1000).length])
    }
    result.push('')
  }
  para('## 自然停留与回收')
  para('每组结束后再停留三秒，然后请求垃圾回收。诊断组在第 60 轮已做过一次回收。画布抽样使用弱引用，空画布对象也计入存活数。')
  head(['组别','状态','WebView2','JS 堆','DOM 节点','监听器','存活 / 抽样画布','画布像素'])
  for(const {name,base,rest,collected} of data) for(const [state,r] of [['开书前',base],['停留',rest],['回收后',collected]]) {
    row([name,state,r.working?mb(r.working.webViewBytes):'—',mb(r.usedSize),fmt(r.dom.nodes),fmt(r.dom.jsEventListeners),
      r.page.retained+' / '+r.page.sampled,fmt(r.page.pixels)])
  }
  result.push('')
  para('## 每十轮回收后的私有内存')
  para('私有内存使用 Windows PrivateMemorySize64。渲染进程、GPU 进程是 WebView2 合计的一部分。内存提交量与工作集是不同指标，GPU 进程的数据不代表设备显存。')
  head(['组别','轮次','主程序','WebView2','渲染进程','GPU 进程','JS 堆','DOM 节点','监听器'])
  for (const {name,checkpoints} of data.slice(1)) for (const c of checkpoints) {
    const w=c.working
    row([name,c.page.closes,mb(w.hostPrivate),mb(w.webViewPrivate),mb(w.rendererPrivate),mb(w.gpuPrivate),
      mb(c.usedSize),fmt(c.dom.nodes),fmt(c.dom.jsEventListeners)])
  }
  return result.join('\n')+'\n'
}
if (import.meta.main) {
  const read = async mode=>JSON.parse(await readFile(evidence('results','windows-'+mode+'-60.json'),'utf8'))
  process.stdout.write(retentionTables(await Promise.all(modes.map(read))))
}
