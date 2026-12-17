import { pressure } from './audit.mjs'
import { fixture, progress } from './driver.jsx'
import { all, covered, currentPage, elapsed, expect, frame, key, slots, until, visible, visibleCanvases } from './dom.mjs'

function cadence(intervals) {
  const sorted = intervals.slice().sort((a, b) => a - b)
  const quantile = p => Math.round(sorted[Math.ceil(p * sorted.length) - 1] * 100) / 100
  return { n: sorted.length, p50: quantile(0.5), p95: quantile(0.95), max: quantile(1),
    over25: sorted.filter(t => t > 25).length }
}

// One input per actual animation frame, without waiting for paint, geometry,
// or the text layer. Only the final page is required to be exact. Count
// absent, partially covered and low-resolution frames separately.
async function rapid(d) {
  const scale = 1.5
  let page = 840
  d.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress('single', page, scale), observe: true })
  await d.waitForExact(page, scale)
  const summary = d.stats.turns = { legs: [], wrong: 0, late: 0, blank: 0, partial: 0, preview: 0, exact: 0 }
  const intervals = []
  let previous = await frame()
  let last
  const before = d.stats.renders
  for (const steps of [60, -30, 30]) {
    const leg = { steps, blank: 0, partial: 0, preview: 0, exact: 0 }
    summary.legs.push(leg)
    for (let n = 0; n < Math.abs(steps); ++n) {
      page += Math.sign(steps)
      last = performance.now()
      key(steps > 0 ? 'PageDown' : 'PageUp', { repeat: n > 0 })
      const time = await frame()
      intervals.push(time - previous)
      previous = time
      const label = currentPage()
      if (label !== page) ++summary.late
      const tiles = all('.lg-page canvas').filter(c => c.width && c.height && visible(c))
      for (const c of tiles) {
        const requested = d.draws.get(c)?.pageNo
        const mounted = Number(c.closest('[data-page]')?.dataset.page)
        if (requested !== mounted || requested !== label) {
          ++summary.wrong
          summary.firstMismatch ??= { step: intervals.length, page, label, requested, mounted }
        }
      }
      let kind = 'blank'
      if (tiles.length && label === page) {
        if (!covered(page, tiles)) kind = 'partial'
        else if (tiles.every(c => {
          const req = d.draws.get(c)
          return req?.scale === scale && (req.pixelRatio ?? 1) === devicePixelRatio
            && (!req.clipBox || req.clipBox.w === c.width && req.clipBox.h === c.height)
        })) kind = 'exact'
        else kind = 'preview'
      }
      ++leg[kind]
      ++summary[kind]
    }
  }
  summary.cadence = cadence(intervals)
  await d.waitForExact(900, scale)
  summary.finalMs = elapsed(last)
  summary.renders = d.stats.renders - before
  summary.finalTiles = visibleCanvases(900).length
  expect((await d.selectAndCopy(900)).includes('DEEPANCHOR'), 'Lost selectable target after reversing direction')
  expect(!summary.wrong && !summary.late, 'Mismatched page in rapid keyboard turns')
  expect(slots().join() === '900', 'Retained stale page slots after rapid turns')
}

async function closeDuringTurn(d) {
  const book = fixture()
  const done = Promise.withResolvers()
  d.cleanup.push(book.release, done.resolve)
  const original = book.doc.getPage.bind(book.doc)
  const held = []
  book.doc.getPage = async n => {
    const page = await original(n)
    if (n !== 724) return page
    const render = page.render.bind(page)
    page.render = req => {
      const task = render(req)
      return {
        cancel() { task.cancel() },
        promise: task.promise.then(async canvas => {
          held.push(canvas)
          await done.promise
          return canvas
        }),
      }
    }
    return page
  }
  d.mount({ doc: book.doc, progress: progress('single', 700), observe: true })
  await d.waitForExact(700, 1.5)
  for (let i = 0; i < 24; ++i) {
    key('PageDown', { repeat: i > 0 })
    await frame()
  }
  await until('Blocked final paint', () => currentPage() === 724 && held.length)
  d.stats.blocked = held.length
  d.unmount()
  const writes = d.stats.progress.slice()
  done.resolve()
  await until('Closed reader retired late canvases', () => held.every(c => !c.isConnected && !c.width && !c.height))
  await frame()
  await frame()
  expect(!slots().length && !all('.lg-reader canvas').length, 'Closed reader republished a page')
  expect(writes.at(-1) === 724 && d.stats.progress.join() === writes.join(), 'Late writes after closing during a turn')
}

export async function turns(test) {
  await test('rapid-real-reverse', rapid)
  await test('rapid-close-while-painting', closeDuringTurn)
  await pressure(test, true)
}

// Keep strong references deliberately in this separate, untimed test. A
// detached canvas is still a pixel allocation until its dimensions are zero.
export async function retirement(test) {
  await test('retire-turn-previews', async d => {
    const book = fixture()
    d.cleanup.push(book.release)
    const original = book.doc.getPage.bind(book.doc)
    const previews = new Set()
    const target = 1.5
    const size = () => [...previews].reduce((sum, c) => sum + c.width * c.height * 4, 0)
    const stats = d.stats.previews = { allocated: 0, retainedPeak: 0, mounted: 0 }
    book.doc.getPage = async n => {
      const page = await original(n)
      const render = page.render.bind(page)
      page.render = req => {
        const task = render(req)
        if (req.scale * (req.pixelRatio ?? 1) < target * devicePixelRatio) {
          task.promise.then(c => {
            previews.add(c)
            stats.allocated += c.width * c.height * 4
            stats.retainedPeak = Math.max(stats.retainedPeak, size())
          }, () => {})
        }
        return task
      }
      return page
    }
    d.mount({ doc: book.doc, progress: progress('single', 700, target), observe: true })
    await d.waitForExact(700, target)
    for (const steps of [24, -12, 12]) {
      for (let i = 0; i < Math.abs(steps); ++i) {
        key(steps > 0 ? 'PageDown' : 'PageUp', { repeat: i > 0 })
        await frame()
        if ([...previews].some(c => c.isConnected)) ++stats.mounted
      }
    }
    await d.waitForExact(724, target)
    stats.afterTurns = size()
    d.api.goToPage(900)
    await d.waitForExact(900, target)
    for (let i = 0; i < 6; ++i) await frame()
    stats.count = previews.size
    stats.afterJump = size()
    stats.detached = [...previews].every(c => !c.isConnected)
    d.unmount()
    await frame()
    await frame()
    stats.afterClose = size()
    expect(stats.count && stats.allocated, 'No previews exercised on this display')
    expect(stats.detached && !stats.afterJump, 'A remote jump retained old preview pixels')
    expect(!stats.afterClose, 'Closing retained preview pixels')
  })
}
