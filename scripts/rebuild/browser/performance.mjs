import { progress } from './driver.jsx'
import { $, all, covered, currentPage, elapsed, expect, frame, key, reader, slot, until, visible, visibleCanvases } from './dom.mjs'

function distribution(samples) {
  if (!samples.length) return null
  const sorted = [...samples].sort((a, b) => a - b)
  const percentile = p => Math.round(sorted[Math.ceil(sorted.length * p) - 1] * 100) / 100
  return { n: samples.length, p50: percentile(.5), p95: percentile(.95), max: percentile(1) }
}

function record(driver) {
  const events = []
  const longTasks = []
  const listener = ({ detail }) => events.push(detail)
  const observer = new PerformanceObserver(entries => {
    for (const e of entries.getEntries()) longTasks.push(e.duration)
  })
  window.addEventListener('legere:perf', listener)
  sessionStorage.setItem('legere.perf', '1')
  driver.cleanup.push(() => {
    sessionStorage.removeItem('legere.perf')
    window.removeEventListener('legere:perf', listener)
    observer.disconnect()
  })
  const intervals = []
  let previous
  return {
    async start() {
      events.length = 0
      previous = await frame()
      observer.observe({ type: 'longtask' })
    },
    async next() {
      const t = await frame()
      intervals.push(t - previous)
      previous = t
    },
    finish(frameBudget) {
      const layouts = events.filter(e => e.event === 'layout')
      const views = events.filter(e => e.event === 'viewport')
      for (const task of observer.takeRecords()) longTasks.push(task.duration)
      const result = {
        frames: distribution(intervals), longTasks: distribution(longTasks),
        over25ms: intervals.filter(ms => ms > 25).length,
        layoutMs: distribution(layouts.map(e => e.ms)),
      }
      if (frameBudget > 0) {
        result.frameBudgetMs = frameBudget
        result.missedFrames = intervals.reduce((n, dt) => n + Math.max(0, Math.round(dt / frameBudget) - 1), 0)
      }
      if (layouts.length) {
        result.slotExcess = Math.max(...layouts.map(e => e.slots - e.visible - e.pins))
        result.slotsPeak = Math.max(...layouts.map(e => e.slots))
      }
      if (views.length) {
        result.bitmapBytes = Math.max(...views.map(e => e.bitmapBytes))
        result.protectedBytes = Math.max(...views.map(e => e.protectedBytes))
        result.inFlightPixels = Math.max(...views.map(e => e.inFlightPixels))
        result.cancellations = events.filter(e => e.event === 'tile-cancel').length
      }
      return result
    },
  }
}

async function quiet(driver) {
  let seen = -1
  let stable = 0
  await until('Quiescent request stream', () => {
    if (driver.requests.length !== seen) stable = 0
    seen = driver.requests.length
    return ++stable >= 6
  })
}
function wheel(deltaY, x, y) {
  const accepted = reader().dispatchEvent(new WheelEvent('wheel', {
    bubbles: true, cancelable: true, ctrlKey: true, deltaY, clientX: x, clientY: y,
  }))
  expect(!accepted, 'Wheel would also zoom browser')
}
function sample(driver, summary) {
  const canvases = all('canvas', slot(1))
  const scales = new Set(canvases.map(c => driver.draws.get(c)?.scale))
  const bytes = canvases.reduce((acc, c) => acc + c.width * c.height * 4, 0)
  summary.domCanvasBytesPeak = Math.max(bytes, summary.domCanvasBytesPeak)
  summary.domTilesPeak = Math.max(canvases.length, summary.domTilesPeak)
  summary.layersPeak = Math.max(scales.size, summary.layersPeak)
  if (!covered(1)) ++summary.gaps
}

function zoomCase(test, minIntervalMs = 0) {
  return test(minIntervalMs ? 'zoom-slow' : 'zoom-poster', async d => {
    const recording = record(d)
    d.mount({ pdf: 'reader/poster.pdf', progress: progress('single', 1, 1), observe: true })
    await d.waitForVisibleCanvas(1)
    await d.waitForExact(1, 1)
    reader().scrollTo(2100, 2450)
    await d.waitForExact(1, 1)
    await quiet(d)
    const x = 356
    const y = 268
    const start = slot(1).getBoundingClientRect()
    const u = (x - start.left) / start.width
    const v = (y - start.top) / start.height
    const summary = { domCanvasBytesPeak: 0, domTilesPeak: 0, layersPeak: 0, gaps: 0 }
    const cadence = []
    const before = d.stats.renders
    await recording.start()
    const t = performance.now()
    let lastInput = t
    for (let i = 0; i < 60; ++i) {
      const now = performance.now()
      if (i) cadence.push(now - lastInput)
      lastInput = now
      wheel(-1, x, y)
      do {
        await recording.next()
        sample(d, summary)
        if (!summary.firstDisplayMs && slot(1).getBoundingClientRect().width !== start.width) {
          summary.firstDisplayMs = elapsed(t)
        }
      } while (i < 59 && performance.now() - lastInput < minIntervalMs)
    }
    await frame()
    await frame()
    const scale = d.api.scale
    expect(scale > 1, 'Gesture did not change display scale')
    await d.waitForExact(1, scale)
    const timeToExactMs = elapsed(lastInput)
    const end = slot(1).getBoundingClientRect()
    const dx = end.left + u * end.width - x
    const dy = end.top + v * end.height - y
    const anchorShiftPx = Math.round(Math.max(Math.abs(dx), Math.abs(dy)) * 100) / 100
    const data = { ...recording.finish(), ...summary, scale, timeToExactMs, anchorShiftPx, gestureMs: elapsed(t),
      cadenceMs: distribution(cadence), renders: d.stats.renders - before }
    d.stats.gesture = data
    if (!minIntervalMs) {
      const keyboard = performance.now()
      d.stats.stage = 'keyboard'
      key('+', { ctrlKey: true })
      await until('Keyboard zoom', () => d.api.scale > scale)
      await d.waitForExact(1, d.api.scale)
      d.stats.keyboardMs = elapsed(keyboard)
      const movedX = reader().scrollLeft + 1130
      d.stats.stage = 'pan'
      reader().scrollLeft = movedX
      await d.waitForExact(1, d.api.scale)
      expect(Math.abs(reader().scrollLeft - movedX) <= 1, 'Cannot pan large page')
      d.stats.stage = 'reverse'
      for (let i = 0; i < 24; ++i) {
        wheel(i < 12 ? -9 : 9, x, y)
        reader().scrollLeft += i < 12 ? 15 : -15
        await frame()
      }
      await frame()
      await frame()
      await d.waitForExact(1, d.api.scale)
      delete d.stats.stage
    }
    expect(!summary.gaps, 'Visible gaps while zooming in')
    expect(summary.firstDisplayMs > 0, 'Gesture did not update rendered dimensions')
    expect(anchorShiftPx <= 1, 'Zoom anchor drifted by ' + anchorShiftPx)
    expect(scale === 1.12, 'Dropped wheel input during 60 steps')
  })
}

export const slowGesture = test => zoomCase(test, 65)

// A deep slot moves thousands of CSS pixels in content coordinates with every
// small step. Observe after each rAF, before another frame can hide a late commit.
export async function deepGesture(test) {
  await test('zoom-continuous-900', async d => {
    const recording = record(d)
    d.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress('continuous', 900, 1.5), observe: true })
    await d.waitForVisibleCanvas(900)
    await d.waitForExact(900, 1.5)
    await quiet(d)
    const idle = []
    let previous = await frame()
    for (let i = 0; i < 10; ++i) {
      const next = await frame()
      idle.push(next - previous)
      previous = next
    }
    const x = 548, y = 466
    const start = slot(900).getBoundingClientRect()
    const u = (x - start.left) / start.width
    const v = (y - start.top) / start.height
    expect(0 < u && u < 1 && 0 < v && v < 1, 'Pointer outside page 900')
    const round = n => Math.round(n * 1000) / 1000
    const point = () => {
      const rect = slot(900)?.getBoundingClientRect()
      if (!rect) return { page: currentPage(), missing: true }
      return { page: currentPage(), scrollTop: round(reader().scrollTop), top: round(rect.top),
        left: round(rect.left), width: round(rect.width), height: round(rect.height),
        dx: round(rect.left + u * rect.width - x), dy: round(rect.top + v * rect.height - y) }
    }
    const gesture = d.stats.gesture = { x, y, start: point(), blank: 0, gaps: 0, wrongPage: 0, anchorPeakPx: 0 }
    const before = d.stats.renders
    await recording.start()
    const t = performance.now()
    let lastInput = t
    for (let i = 1; i <= 60; ++i) {
      lastInput = performance.now()
      wheel(-1, x, y)
      await recording.next()
      const at = point()
      if (!gesture.firstDisplayMs && at.width !== gesture.start.width) gesture.firstDisplayMs = elapsed(t)
      const canvases = visibleCanvases(900)
      if (!canvases.length) ++gesture.blank
      if (!covered(900, canvases)) {
        gesture.firstGap ??= { step: i, ...at }
        ++gesture.gaps
      }
      if (at.page !== 900 || at.missing) ++gesture.wrongPage
      if (!at.missing) gesture.anchorPeakPx = Math.max(gesture.anchorPeakPx, Math.abs(at.dx), Math.abs(at.dy))
    }
    Object.assign(gesture, recording.finish(distribution(idle).p50), { lastInput: point() })
    await d.waitForExact(900, 1.71)
    const end = point()
    Object.assign(gesture, { timeToExactMs: elapsed(lastInput), scale: d.api.scale, end, renders: d.stats.renders - before })
    expect(gesture.scale === 1.71, 'Lost wheel steps')
    expect(!gesture.wrongPage && end.page === 900, 'Moved away from page 900')
    expect(!gesture.blank && !gesture.gaps, 'Missing visible coverage during deep zoom')
    expect(Math.max(gesture.anchorPeakPx, Math.abs(end.dx), Math.abs(end.dy)) <= 1, 'Deep zoom anchor drift')
  })
}

export async function performanceCases(test) {
  await zoomCase(test)
  await test('scroll-120-frames', async d => {
    const recording = record(d)
    d.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress('continuous', 900, 1.5), observe: true })
    await d.waitForVisibleCanvas(900)
    await d.waitForExact(900, 1.5)
    await quiet(d)
    const pages = document.getElementsByClassName('lg-page')
    let domSlotsPeak = 0
    await recording.start()
    for (let i = 0; i < 120; ++i) {
      reader().scrollTop += 96
      await recording.next()
      domSlotsPeak = Math.max(pages.length, domSlotsPeak)
    }
    await quiet(d)
    const data = recording.finish()
    const endPage = currentPage()
    d.stats.scroll = { ...data, domSlotsPeak, endPage }
    expect(endPage > 900, 'Unable to scroll down')
    await d.waitForExact(endPage, 1.5)
    const intersecting = all('.lg-page').filter(visible).length
    expect(pages.length <= intersecting + 4, 'Unbounded page slots')
    if (data.layoutMs) expect(data.slotExcess <= 4, 'Overscan exceeds four unpinned slots')
  })
  await test('resize-and-dpi', async d => {
    d.mount({ pdf: 'reader/poster.pdf', progress: progress('single', 1, 1), observe: true })
    await d.waitForVisibleCanvas(1)
    await d.waitForExact(1, 1)
    const old = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
    const restore = () => Object.defineProperty(window, 'devicePixelRatio', old)
    const width = $('#root').style.width
    d.cleanup.push(restore, () => { $('#root').style.width = width })
    Object.defineProperty(window, 'devicePixelRatio', { value: devicePixelRatio === 1 ? 2 : 1, configurable: true })
    $('#root').style.width = '768px'
    window.dispatchEvent(new Event('resize'))
    await d.waitForExact(1, 1)
    restore()
    $('#root').style.width = width
    window.dispatchEvent(new Event('resize'))
    await d.waitForExact(1, 1)
  })
}
