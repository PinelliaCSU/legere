// Recreate the final Windows tables from every observation, including failures.
// No thresholding on host load, frame duration, timeouts or pass/fail.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { evidence } from './v13-archive.mjs'

const inputs = ['windows-final','windows-volume','windows-turns','windows-volume-index','windows-trace']
const labels = {
  indexing:'索引中，分散页树', idle:'空闲，分散页树', single:'混排单页模式', compact:'集中页树',
  long:'12,000 页', raw:'35 MP 原始图', volume:'526 MiB 图文书',
  volumeIndex:'526 MiB 图文书，索引中',
  rapid:'每帧按键', repeat:'每四帧按键', scroll:'连续滚动',
  scrollTrace:'连续滚动，主线程跟踪',
}
const fmt = n=>Number.isFinite(n)?n.toLocaleString('en-US',{maximumFractionDigits:3}):'—'
function median(values) {
  const a = values.toSorted((a,b)=>a-b)
  return (a[Math.floor(a.length/2)]+a[Math.floor((a.length-1)/2)])/2
}
const maximum = a=>Math.max(...a)
const sum = a=>a.reduce((x,y)=>x+y,0)

export function windowsTables(...reports) {
  const [{releases,environment,rounds}] = reports
  assert.equal(rounds,2)
  for (const r of reports) {
    assert.deepEqual(r.releases,releases)
    assert.deepEqual(r.environment,environment)
    assert.equal(r.rounds,rounds)
    assert(!r.tuning)
  }
  const data = reports.flatMap(r=>r.measurements)
  assert.equal(reports.length,inputs.length)
  assert.equal(data.length,96)
  const out = []
  const row = values=>out.push('| '+values.join(' | ')+' |')
  const para = s=>out.push(s,'')
  const head = columns=>{
    row(columns)
    row(columns.map((_,i)=>i?'---:':'---'))
  }
  const entries = Object.entries(labels).flatMap(([scenario,label])=>{
    const observations = data.filter(t=>t.scenario===scenario)
    assert.equal(observations.map(t=>t.variant).join(''),'ABBA'.repeat(rounds))
    return ['A','B'].map(variant=>{
      const subset = observations.filter(r=>r.variant===variant)
      const measure = (fn,aggregate=median,unit=1)=>{
        const values = subset.map(fn).filter(Number.isFinite)
        if (!values.length) return '—'
        return fmt(aggregate(values)/unit)+(values.length===subset.length?'':' (n='+values.length+')')
      }
      const busy = subset.map(t=>t.host.busyPercent)
      const rates = fmt(Math.min(...busy))+'–'+fmt(Math.max(...busy))
      return { label:label+' '+variant, scenario, subset, measure, rates }
    })
  })
  para('# Windows v1.3 发行程序逐场景结果')
  para('本表由[汇总脚本](../../scripts/rebuild/windows-tables.mjs)从[开书](results/windows-final.json)、[图文书](results/windows-volume.json)、[翻页](results/windows-turns.json)、[图文书并发索引](results/windows-volume-index.json)和[滚动跟踪](results/windows-trace.json)共 96 个进程的逐次记录重建。详见[环境、测量边界和操作步骤](windows.md)。')
  para('A 为 v1.2，B 为 v1.3。每个场景按 ABBA 重复两轮，每行 4 个新进程。空闲指书库索引暂停，电脑仍有正常负载。数值默认取四次中位数，缺测用横线标明，部分缺测注明可用次数。保留失败进程在失败前测到的数值，截止时间后才出现的首块仍算超时。')
  para('程序 SHA-256 如下。')
  for (const variant of 'AB') out.push('- '+variant+'  `'+releases[variant]+'`')
  out.push('')
  para('## 续读和传输')
  para('采用 1,200 页混排书、第 900 页，另测 12,000 页文献的第 900 页及扫描图第 1 页。毫秒从内嵌页面导航起算。初始精绘需同时满足目标比例、像素密度和可见区域覆盖要求。失败列包括后续操作的断言失败，超时列只看开书阶段。')
  const opening = entries.filter(r=>!r.subset[0].turns)
  head(['场景','首块 ms','文字 ms','完整覆盖 ms','精绘 ms','失败','超时','CPU 繁忙 %'])
  for (const {label,measure:m,rates} of opening) row([label,m(r=>r.first),m(r=>r.selectable),
    m(r=>r.covered),m(r=>r.exact),m(r=>+!r.pass,sum),m(r=>+!!r.openDeadlineMiss,sum),rates])
  out.push('')
  para('只有新版记录应用内文档就绪和目标页测量事件。请求页数是首块之前应用几何请求的去重页数，协议请求和字节数统计到开书检查点。保留量取整组最高值，旧版只能给出最大单响应下界。')
  head(['场景','文档 ms','目标尺寸 ms','请求页数最大','协议请求','响应体 B','保留量 MiB','页槽最大'])
  for (const {label,measure:m} of opening) row([label,m(r=>r.document),m(r=>r.measured),
    m(r=>r.session?r.firstPages.length:undefined,maximum),m(r=>r.protocolCount),m(r=>r.bytes),
    m(r=>r.peakHeld,maximum,1024**2),m(r=>r.peakSlots,maximum)])
  out.push('')
  para('## 缩放和导航')
  para('帧数、空白、有缺口及页码滞后列取总数。帧 p50 和 p95 先在每次动作内计算，再取中位数。最慢帧、锚点最大偏移、布局最高 p95 和缓存峰值列取整组最高值。缩放检查第 900 页，缺口帧包含全部无图帧。')
  head(['场景','帧数','无图','有缺口','p50 ms','p95 ms','最慢帧 ms','最大偏移 px','停手 ms','键盘缩放 ms','翻至 901 ms'])
  for (const {label,measure:m,subset} of entries.filter(r=>r.subset[0].exercise)) {
    const ex = (key,op)=>m(r=>r.exercise[key],op)
    for (const r of subset) assert.equal(r.exercise.steps,60)
    row([label,ex('steps',sum),ex('blankFrames',sum),ex('holeFrames',sum),m(r=>r.exercise.framesMs.p50),
      m(r=>r.exercise.framesMs.p95),m(r=>r.exercise.framesMs.max,maximum),ex('drift',maximum),
      ex('settleMs'),ex('keyboardMs'),ex('nextMs')])
  }
  out.push('')
  para('连续滚动每步 32 CSS px。视口无图时没有相交画布，当前页无图包含只看得到相邻页的情况。停手检查末页连续两帧的文字、比例和覆盖，计到第一帧。布局时间只包括阅读器记录的一次布局操作。')
  head(['场景','帧数','视口无图','当前页无图','页码滞后','p50 ms','p95 ms','最慢帧 ms','布局最高 p95 ms','停手 ms','缓存 MiB','失败'])
  for (const {label,measure:m,scenario} of entries.filter(r=>r.subset[0].turns)) {
    const t = (key,op,unit)=>m(r=>r.turns[key],op,unit)
    row([label,m(r=>r.turns.framesMs.n,sum),t('blank',sum),t('currentBlank',sum),scenario.startsWith('scroll')?'—':t('lag',sum),
      m(r=>r.turns.framesMs.p50),m(r=>r.turns.framesMs.p95),m(r=>r.turns.framesMs.max,maximum),
      m(r=>r.turns.layoutMs?.p95,maximum),t('settleMs'),t('peakCacheBytes',maximum,1024**2),m(r=>+!r.pass,sum)])
  }
  out.push('')
  para('## 滚动主线程分帧跟踪')
  para('跟踪组另启 8 个进程，不与普通滚动混算。每个进程 240 帧，脚本列将嵌套回调与微任务的时间区间合并后按帧切分。包括同步布局和测量本身，不等于纯 JavaScript 的 CPU 时间。最后两列统计帧间隔超过阈值的次数。')
  head(['进程','帧数','脚本 p50 ms','脚本 p95 ms','脚本最长 ms','帧间隔 p50 ms','帧间隔 p95 ms','最长帧 ms','>25 ms','>50 ms'])
  for (const [i,r] of data.filter(r=>r.scenario==='scrollTrace').entries()) {
    const {scriptMs:s,frameMs:f} = r.frameTrace
    assert.equal(s.n,240)
    row([String(i+1)+' · '+r.variant,s.n,s.p50,s.p95,s.max,f.p50,f.p95,f.max,r.turns.over25Ms,r.turns.over50Ms])
  }
  out.push('')
  para('## 工作集')
  para('单位为 MiB。峰值是每次进程采样的最高值再取中位数，回主页为返回约两秒后最后一次采样。主程序和 WebView2 子树分开列，工作集包含共享页，两列相加无法得到私有内存用量。')
  head(['场景','主程序峰值','WebView2 峰值','主程序回主页','WebView2 回主页','CPU 繁忙 %'])
  for (const {label,measure:m,rates} of entries) row([label,m(r=>r.memoryStats.host.max,median,1024**2),
    m(r=>r.memoryStats.webview.max,median,1024**2),m(r=>r.memoryStats.home.hostBytes,median,1024**2),
    m(r=>r.memoryStats.home.webViewBytes,median,1024**2),rates])
  return out.join('\n')+'\n'
}

if (import.meta.main) {
  const files = process.argv.slice(2)
  const paths = files.length?files:inputs.map(name=>evidence('results',name+'.json'))
  assert.equal(paths.length,inputs.length,'Supply the opening, volume, turns, concurrent volume and scroll trace reports')
  const reports = await Promise.all(paths.map(async path=>JSON.parse(await readFile(path,'utf8'))))
  process.stdout.write(windowsTables(...reports))
}
