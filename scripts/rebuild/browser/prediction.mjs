import { pdfEngine } from '@subject/pdf-engine'
import { fixture, progress } from './driver.jsx'
import { $, click, currentPage, elapsed, expect, frame, slot, slots, until, visibleCanvases } from './dom.mjs'

const settle = async () => {
  for (let i = 0; i < 6; ++i) await frame()
}
const turn = direction => click('.lg-reader-dock [aria-label="' + (direction > 0 ? '下一页' : '上一页') + '"]')

// Use the real PDF.js page and observe only canvases for the next predicted
// page. No references to unrelated bitmaps survive this individual test.
async function reuse(d, direction) {
  const from = 900
  const next = from + direction
  const predicted = next + direction
  const doc = await pdfEngine.openDocument({ url: location.origin + '/reader/mixed-1200.pdf', docId: 7 })
  const original = doc.getPage.bind(doc)
  const seen = new WeakSet()
  const prepared = new Set()
  let recording = true
  let bytes = 0
  doc.getPage = async n => {
    const page = await original(n)
    if (n === predicted && !seen.has(page)) {
      seen.add(page)
      const render = page.render.bind(page)
      page.render = req => {
        const task = render(req)
        task.promise.then(canvas => {
          if (!recording) return
          prepared.add(canvas)
          bytes += canvas.width * canvas.height * 4
        }, () => {})
        return task
      }
    }
    return page
  }
  d.mount({ doc, progress: progress('single', from), observe: true })
  await d.waitForExact(from, 1.5)
  await settle()
  expect(d.requests.every(n => n === from), 'Speculated during initial resume')
  turn(direction)
  await d.waitForExact(next, 1.5)
  await until('Prefetched canvas on ' + predicted, () => prepared.size)
  await settle()
  recording = false
  const data = d.stats.prediction = { predicted, prepared: prepared.size, bytes, requests: [...new Set(d.requests)] }
  expect(data.prepared <= 4 && bytes <= 16 * 1024 * 1024, 'Speculative raster exceeded four 1024-square tiles')
  expect(data.requests.join() === [from, next, predicted].join(), 'Read beyond the next step')
  expect(slots().join() === String(next) && !slot(predicted) && [...prepared].every(c => !c.isConnected),
    'Predicted canvases were mounted early')
  const start = performance.now()
  turn(direction)
  await d.waitForExact(predicted, 1.5)
  data.exactMs = elapsed(start)
  const visible = visibleCanvases(predicted)
  data.visible = visible.length
  data.reused = visible.filter(c => prepared.has(c)).length
  expect(data.reused > 0 && data.reused === data.prepared, 'Visible page did not reuse its prefetched canvas objects')
  expect(currentPage() === predicted && !$('.lg-page-placeholder button'), 'Incorrect page after prediction')
}

async function injected(d, issue) {
  const book = fixture()
  const gate = Promise.withResolvers()
  d.cleanup.push(book.release, gate.resolve)
  const original = book.doc.getPage.bind(book.doc)
  const held = []
  const data = d.stats.prediction = { measurements: 0, paints: 0, canceled: 0 }
  book.doc.getPage = async n => {
    if (n !== 902) return original(n)
    ++data.measurements
    if (issue === 'geometry' && data.measurements === 1) throw Error('Injected speculative geometry failure')
    const page = await original(n)
    const render = page.render.bind(page)
    page.render = req => {
      ++data.paints
      if (issue === 'paint' && data.paints === 1) {
        return { cancel() {}, promise: Promise.reject(Error('Injected speculative paint failure')) }
      }
      const task = render(req)
      if (issue !== 'switch') return task
      return {
        cancel() { ++data.canceled },
        promise: task.promise.then(async c => {
          held.push(c)
          await gate.promise
          return c
        }),
      }
    }
    return page
  }
  d.mount({ doc: book.doc, progress: progress('single', 900), observe: true })
  await d.waitForExact(900, 1.5)
  turn(1)
  await d.waitForExact(901, 1.5)
  await until('Reached speculative ' + issue, () => issue === 'geometry' ? data.measurements : data.paints)
  await settle()
  expect(!$('.lg-page-placeholder button') && !slot(902) && currentPage() === 901, 'Prediction error changed visible page')
  if (issue !== 'switch') {
    data.beforeVisible = { measurements: data.measurements, paints: data.paints }
    expect(issue === 'geometry' ? data.measurements === 1 : data.paints <= 4, 'Repeated failed prefetch without new input')
    turn(1)
    await d.waitForExact(902, 1.5)
    expect(!$('.lg-page-placeholder button'), 'Speculative failure poisoned a visible page')
    return
  }
  expect(held.length && held.length <= 4, 'No pending speculative work')
  d.api.goToPage(42)
  await d.waitForExact(42, 1.5)
  data.held = held.length
  gate.resolve()
  await until('Retire late predictions', () => held.every(canvas => !canvas.width && !canvas.height))
  await settle()
  data.requests = [...new Set(d.requests)]
  expect(data.canceled === held.length && data.requests.join() === '900,901,902,42',
    'Remote jump did not stop speculative work')
  expect(slots().join() === '42' && currentPage() === 42, 'Late prediction replaced the jump target')
}

export async function prediction(test) {
  await test('predict-burst-budget', async d => {
    const book = fixture()
    d.cleanup.push(book.release)
    d.mount({ doc: book.doc, progress: progress('single', 700), observe: true })
    await d.waitForExact(700, 1.5)
    expect(d.requests.every(n => n === 700), 'Measured pages before a turn')
    d.api.goToPage(701)
    d.api.goToPage(702)
    await d.waitForExact(702, 1.5)
    await settle()
    const measurements = [...new Set(d.requests)].sort()
    const renders = [...new Set(book.rendered)].sort()
    d.stats.burst = { measurements, renders }
    expect(measurements.join() === '700,701,702,703,704,705,706', 'Wrong geometry prediction horizon')
    expect(renders.includes(705) && renders.every(n => n <= 705), 'Raster work exceeded three pages ahead')
    expect(slots().join() === '702', 'Speculation mounted a hidden page')
  })
  await test('predict-forward', d => reuse(d, 1))
  await test('predict-reverse', d => reuse(d, -1))
  for (const issue of ['geometry', 'paint', 'switch']) {
    await test('predict-' + issue, d => injected(d, issue))
  }
}
