// Standalone 12k-page, high-frequency Ctrl+F stress test. The fixture contains
// 21 e/E outside the 24 additional lines per page, and seven in each line.
// Its expected count is independent of PDF.js and Legere's search algorithm.
import { progress } from './driver.jsx'
import { $, all, click, currentPage, elapsed, expect, frame, key, search, slot, text, until, visible } from './dom.mjs'

const pages = 12000
const perPage = 21 + 24 * 7
const expected = pages * perPage
const scenario = '?case=frequent'
const transport = async () => (await fetch('/transport/stats' + scenario)).json()
const heap = () => performance.memory.usedJSHeapSize
const meter = () => {
  const match = $('.lg-find-meter')?.textContent.match(/(\d+)\/(\d+)\s*处/)
  return match ? { ordinal: Number(match[1]), count: Number(match[2]) } : null
}
const active = page => visible(slot(page)?.querySelector('[data-active-hit]'))

async function retained() {
  // Keep forced collections outside every timed interaction.
  await frame()
  globalThis.gc()
  await frame()
  globalThis.gc()
  return heap()
}

function distribution(values) {
  if (!values.length) return { n: 0 }
  const sorted = values.slice().sort((a, b) => a - b)
  const at = p => Math.round(sorted[Math.ceil(p * sorted.length) - 1] * 100) / 100
  return { n: sorted.length, p50: at(.5), p95: at(.95), max: at(1) }
}

async function scan(d, sample) {
  const intervals = []
  const tasks = []
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) tasks.push(entry.duration)
  })
  observer.observe({ type: 'longtask' })
  let previous = await frame()
  let raf = 0
  const sampleFrame = time => {
    intervals.push(time - previous)
    previous = time
    sample.bytes.sampledPeak = Math.max(sample.bytes.sampledPeak, heap())
    raf = requestAnimationFrame(sampleFrame)
  }
  raf = requestAnimationFrame(sampleFrame)
  const started = performance.now()
  try {
    await search('e')
    await until('First visible search result', () => meter() && active(1), undefined, 30_000)
    sample.firstMs = elapsed(started)
    await until('All pages searched', () => !$('.lg-find-status')?.textContent.includes('搜索中'), undefined, 230_000)
    sample.completeMs = elapsed(started)
    sample.final = meter()
    sample.bytes.completed = heap()
    sample.bytes.sampledPeak = Math.max(sample.bytes.sampledPeak, sample.bytes.completed)
    sample.applicationPageCalls = d.requests.length
    expect(!$('.lg-docsearch')?.textContent.includes('搜索中断'), 'Full scan interrupted')
    expect(sample.final?.count === expected, 'Expected exactly ' + expected + ' matches')
    expect(sample.final.ordinal === 1, 'Unexpected first result')
    expect(all('.lg-docsearch-list button').length <= 60, 'Mounted the complete results list')
    expect(new Set(d.requests).size === pages, 'Not all pages were reached')
  } finally {
    cancelAnimationFrame(raf)
    for (const entry of observer.takeRecords()) tasks.push(entry.duration)
    observer.disconnect()
    sample.frames = distribution(intervals)
    sample.over25ms = intervals.filter(ms => ms > 25).length
    sample.longTasks = distribution(tasks)
  }
}

async function navigate(d, steps) {
  const input = $('.lg-docsearch input')
  const visit = async (command, page, ordinal, act) => {
    const start = performance.now()
    act()
    await until('Search cursor ' + ordinal, () => currentPage() === page && meter()?.ordinal === ordinal && active(page))
    await d.waitForExact(page, 1.5)
    expect(meter().count === expected, 'Lost occurrences while navigating')
    steps.push({ command, page, ordinal, ms: elapsed(start) })
  }
  await visit('previous', pages, expected, () => key('Enter', { shiftKey: true }, input))
  await visit('next', 1, 1, () => key('Enter', {}, input))
  await visit('next', 1, 2, () => key('Enter', {}, input))
  const list = $('.lg-docsearch-list')
  list.scrollTop = list.scrollHeight
  await until('Last page excerpt', () => list.querySelector('[data-page-no="12000"] mark'))
  list.scrollTop = 59 * list.scrollHeight / pages
  const row = await until('Page 60 in scrolled results', () => list.querySelector('[data-page-no="60"]'))
  await visit('list', 60, 59 * perPage + 1, () => click(row))
  await visit('previous', 59, 59 * perPage, () => key('Enter', { shiftKey: true }, input))
  key('Escape', {}, input)
  await until('Search dismissed', () => !$('.lg-docsearch') && !$('.lg-highlight-layer'))
  expect(currentPage() === 59, 'Dismissal changed the selected page')
}

export async function frequent(test) {
  await test('frequent-12000-pages', async d => {
    expect(typeof globalThis.gc === 'function' && performance.memory?.usedJSHeapSize > 0,
      'Requires Chromium precise heap measurements and exposed GC')
    const { size } = await transport()
    const url = location.origin + '/transport/background-12000.pdf' + scenario
    d.mount({ progress: progress('single', 1, 1.5), observe: true, ipc: {
      document_url: () => ({ url, sizeBytes: size, pageCount: pages, fileName: 'background-12000.pdf' }),
    } })
    await d.waitForVisibleCanvas(1)
    await d.waitForExact(1, 1.5)
    await until('First page selectable', () => text(1, 'P0001'))
    const readerRef = new WeakRef($('.lg-reader'))
    const sample = d.stats.search = { pages, expected, perPage, bytes: {}, navigation: [] }
    sample.before = await transport()
    const bytes = sample.bytes
    bytes.limit = performance.memory.jsHeapSizeLimit
    bytes.openAfterGc = await retained()
    bytes.sampledPeak = bytes.openAfterGc
    await scan(d, sample)
    bytes.resultsAfterGc = await retained()
    bytes.retainedDelta = bytes.resultsAfterGc - bytes.openAfterGc
    sample.after = await transport()
    expect(sample.after.ranges === sample.after.count && sample.after.ranges > 0, 'Unexpected full file request')
    await navigate(d, sample.navigation)
    bytes.dismissedAfterGc = await retained()
    // React may keep the previous render in the alternate tree until a
    // subsequent commit. Measure both the idle dismissal and one later turn.
    d.api.goToPage(61)
    await d.waitForExact(61, 1.5)
    bytes.afterTurnGc = await retained()
    d.unmount()
    await frame()
    bytes.closedAfterGc = await retained()
    await new Promise(resolve => setTimeout(resolve, 1000))
    bytes.closedAfterOneSecondGc = await retained()
    sample.readerCollected = !readerRef.deref()
  })
}
