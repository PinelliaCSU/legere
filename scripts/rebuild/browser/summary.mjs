// Summarize compare.mjs output without silently dropping failed observations.
// A measured metric is kept when a later assertion in that case failed.
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

const { values, positionals: files } = parseArgs({ allowPositionals: true, options: { frames: { type: 'boolean' } } })
if (!files.length) throw Error('Pass one or more compare.mjs JSON files')

const loaded = []
for (const file of files) {
  const input = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '')
  const { format, suite = 'reader', observations, sequence, sourceHashes, fixtures, tools, node, cpu } = JSON.parse(input)
  if (format !== 2 || !/^(ABBA)+$/.test(sequence) || observations.map(o => o.variant).join('') !== sequence) {
    throw Error('Expected complete ABBA observations in format 2')
  }
  const { dpr, browser } = observations[0]
  for (const row of observations) {
    if (row.dpr !== dpr || row.browser !== browser || row.records.some(entry => !entry.name)) {
      throw Error('Inconsistent browser or unhandled script failure')
    }
  }
  const identity = JSON.stringify({ suite, sourceHashes, fixtures, tools, node, cpu, browser })
  if (loaded.length && loaded[0].identity !== identity) throw Error('Experiment inputs changed between reports')
  const group = variant => observations.filter(o => o.variant === variant).map(o => o.records)
  loaded.push({ suite, dpr, identity, a: group('A'), b: group('B') })
}

const table = []
function median(samples, unit = 1) {
  samples.sort((a, b) => a - b)
  const n = samples.length
  const value = (samples[Math.floor(n / 2)] + samples[Math.floor((n - 1) / 2)]) / (2 * unit)
  return Math.round(value * 1000) / 1000
}
function line(label, test, property, unit = 1) {
  const value = rows => {
    const samples = rows.map(row => {
      const entries = row.filter(t => t.name === test)
      if (entries.length !== 1) throw Error('Missing or duplicate case ' + test)
      return property.split('.').reduce((x, key) => x?.[key], entries[0])
    }).filter(Number.isFinite)
    if (!samples.length) return '—'
    const n = samples.length
    return String(median(samples, unit)) + (n === rows.length ? '' : ' (n=' + n + ')')
  }
  table.push([label, ...loaded.flatMap(({ a, b }) => [value(a), value(b)])])
}
if (loaded[0].suite === 'dense') {
  if (values.frames) throw Error('The dense suite does not collect a per-frame trace')
  for (const [label, field] of [
    ['命中数','matches'], ['首次高亮 ms','firstMs'], ['高亮节点数','nodes'],
    ['被动路径数','passivePaths'], ['第一处到第二处 ms','navigation.0.ms'],
    ['第二处到第一处 ms','navigation.1.ms'], ['第一处到末处 ms','navigation.2.ms'],
    ['末处到第一处 ms','navigation.3.ms'],
  ]) line(label,'dense-40000-pdf',field)
  for (const [label, theme] of [['浅色','light'],['深色','dark'],['纸张','paper']]) {
    line(label+'混排被动路径数','dense-mixed-'+theme,'passivePaths')
  }
} else if (loaded[0].suite === 'frequent') {
  if (values.frames) throw Error('Frequent search reports include frame metrics by default')
  for (const [name, property] of [
    ['命中数', 'final.count'], ['查找至首个可见高亮 ms', 'firstMs'], ['全量检索 ms', 'completeMs'],
    ['帧数', 'frames.n'], ['帧间隔 p50 ms', 'frames.p50'], ['帧间隔 p95 ms', 'frames.p95'],
    ['最大帧间隔 ms', 'frames.max'], ['超 25 ms 帧数', 'over25ms'], ['长任务数', 'longTasks.n'],
    ['首项到末项 ms', 'navigation.0.ms'], ['末项回到首项 ms', 'navigation.1.ms'],
    ['同页下一处 ms', 'navigation.2.ms'], ['列表第 60 页 ms', 'navigation.3.ms'],
    ['上一页最后一处 ms', 'navigation.4.ms'], ['打开时响应字节', 'before.bytes'],
    ['完成时累计响应字节', 'after.bytes'], ['完成时累计区间数', 'after.ranges'],
  ]) line(name, 'frequent-12000-pages', 'search.' + property)
  for (const [name, property] of [
    ['打开后 GC', 'openAfterGc'], ['搜索期间采样峰值', 'sampledPeak'], ['完成时', 'completed'],
    ['结果 GC 后', 'resultsAfterGc'], ['相对打开后净增', 'retainedDelta'], ['退出搜索 GC 后', 'dismissedAfterGc'],
    ['再翻一页 GC 后', 'afterTurnGc'], ['卸载后 GC', 'closedAfterGc'], ['卸载一秒后 GC', 'closedAfterOneSecondGc'],
  ]) line(name + ' MiB', 'frequent-12000-pages', 'search.bytes.' + property, 1024 ** 2)
} else {
  for (const [label, mode] of [['连续', 'continuous'], ['单页', 'single']]) {
    for (const [action, field] of [
      ['文档可用', 'documentMs'], ['目标页几何', 'geometryMs'], ['可见首块', 'canvasMs.900'],
      ['完整覆盖', 'coverageMs.900'], ['精绘', 'exactMs.900'], ['读出选区', 'selectionMs'],
      ['首块时不同请求页数', 'distinctAtFirst'], ['首块时挂载页数', 'slotsAtFirst'],
    ]) line(label + '模式 · ' + action, 'mixed-' + mode, field)
  }
  line('查找至首个可见高亮', 'offscreen-deep-find', 'firstHitMs')
  line('查找至检索与首个高亮验证完成', 'offscreen-deep-find', 'completeMs')
  line('滚动帧间隔 p95', 'scroll-120-frames', 'scroll.frames.p95')
  line('滚动峰值页槽', 'scroll-120-frames', 'scroll.domSlotsPeak')
  line('滚动布局 p95', 'scroll-120-frames', 'scroll.layoutMs.p95')
  for (const [label, test] of [['大页快缩放', 'zoom-poster'], ['大页慢缩放', 'zoom-slow'], ['深页连续缩放', 'zoom-continuous-900']]) {
    for (const [action, field] of [
      ['首帧显示变化', 'firstDisplayMs'], ['帧间隔 p95', 'frames.p95'],
      ['停手至精绘', 'timeToExactMs'], ['绘制任务', 'renders'], ['未覆盖帧数', 'gaps'],
    ]) line(label + action, test, 'gesture.' + field)
    if (test !== 'zoom-continuous-900') {
      line(label + '画布峰值 MiB', test, 'gesture.domCanvasBytesPeak', 1024 ** 2)
      line(label + '挂载比例层数峰值', test, 'gesture.layersPeak')
      line(label + '末态漂移 px', test, 'gesture.anchorShiftPx')
    } else {
      line(label + '空帧数', test, 'gesture.blank')
      line(label + '漂移峰值 px', test, 'gesture.anchorPeakPx')
      line(label + '估算丢帧数', test, 'gesture.missedFrames')
    }
  }
  line('键盘放大至精绘', 'zoom-poster', 'keyboardMs')
}
const header = ['动作', ...loaded.flatMap(({ dpr }) => ['A · DPR ' + dpr, 'B · DPR ' + dpr])]
const print = row => console.log('| ' + row.join(' | ') + ' |')
if (values.frames) {
  print(['DPR', '场景', '版本', '帧数', '间隔 p50', '间隔 p95', '最大间隔', '超 25 ms', '长任务', '布局 p95 上界', '峰值缓存 MiB', '在途峰值像素'])
  print(['---:', '---', '---', ...Array(9).fill('---:')])
  for (const { dpr, a, b } of loaded) {
    for (const [test, label] of [['scroll-120-frames', '连续滚动'], ['zoom-poster', '大页快缩放'],
      ['zoom-slow', '大页慢缩放'], ['zoom-continuous-900', '深页连续缩放']]) {
      for (const [version, rows] of [['A', a], ['B', b]]) {
        const runs = rows.map(row => {
          const record = row.find(r => r.name === test)
          return record.scroll ?? record.gesture
        })
        // A metric may be unavailable after a timeout, or the older version
        // may not have recorded it. Do not turn missing measurements into zeros.
        const metric = (field, method) => {
          const samples = runs.map(run => run?.frames ? field(run) : undefined)
          if (!samples.every(Number.isFinite)) return '—'
          if (method === 'sum') return samples.reduce((total, value) => total + value, 0)
          if (method === 'max') return Math.round(Math.max(...samples) * 1000) / 1000
          return median(samples)
        }
        print([dpr, label, version, metric(r => r.frames.n, 'sum'), metric(r => r.frames.p50),
          metric(r => r.frames.p95), metric(r => r.frames.max, 'max'), metric(r => r.over25ms, 'sum'),
          metric(r => r.longTasks?.n ?? (r.longTasks === null ? 0 : undefined), 'sum'),
          metric(r => r.layoutMs?.p95, 'max'), metric(r => r.bitmapBytes / 1024 ** 2, 'max'),
          metric(r => r.inFlightPixels, 'max')])
      }
    }
  }
} else {
  print(header)
  print(header.map((_, i) => i ? '---:' : '---'))
  table.forEach(print)
}
for (const { dpr, a, b } of loaded) {
  for (const [variant, rows] of [['A', a], ['B', b]]) {
    const failures = rows.flat().filter(r => r.error)
    console.error('DPR', dpr, variant, 'n', rows.length, 'failed', failures.length, 'of', rows.flat().length)
    if (variant === 'B' && failures.length) process.exitCode = 1
  }
}
