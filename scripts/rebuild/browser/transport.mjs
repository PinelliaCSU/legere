import { progress } from './driver.jsx'
import { burst } from './range-burst.mjs'
import { $, all, expect, frame, jump, slot, text, until } from './dom.mjs'

const stats = async test => (await fetch('/transport/stats?case=' + test)).json()
async function start(d, scenario) {
  const url = location.origin + '/transport/range-1200.pdf?case=' + scenario
  const { size } = await stats(scenario)
  expect(size > 8 * 1024 * 1024, 'Missing large transport fixture')
  d.mount({ progress: progress(), observe: true, ipc: {
    document_url: () => ({ url, sizeBytes: scenario === 'legacy' ? undefined : size,
      pageCount: 1200, fileName: 'range-1200.pdf' }),
  } })
  return url
}
async function record(d, scenario, url) {
  const { requests, peak } = await stats(scenario)
  const count = code => requests.filter(req => req.status === code).length
  d.stats.transport = {
    full: count(200), ranges: count(206), count: requests.length, peakResponseBytes: peak,
    responseBytes: requests.reduce((n, r) => n + r.bytes, 0),
    browserBodyBytes: performance.getEntriesByName(url).reduce((n, r) => n + r.encodedBodySize, 0),
    requests,
  }
  expect(!count(416), 'Oversized or malformed byte interval')
  return d.stats.transport
}
export async function transport(test) {
  for (const scenario of ['legacy', 'normal', 'compact', 'first', 'later', 'weak-tag', 'missing-tag', 'short-body', 'bad-total']) {
    await test('range-' + scenario, async d => {
      const url = await start(d, scenario)
      await d.waitForVisibleCanvas(900)
      await d.waitForExact(900, 1.5)
      expect((await d.selectAndCopy(900)).includes('DEEPANCHOR'), 'Incorrect transport content')
      const response = await record(d, scenario, url)
      if (scenario === 'normal' || scenario === 'compact') {
        expect(!response.full && response.ranges > 0, 'Unexpected full-file response')
        expect(response.requests[0].start === 0, 'Did not request file start')
        expect(response.requests.every(r => r.bytes <= 8 * 1024 * 1024), 'Oversized response')
        if (scenario === 'compact') {
          expect(response.responseBytes < (await stats(scenario)).size, 'Read entire PDF with compact page tree')
        }
      } else {
        expect(response.full === 1, 'Expected exactly one full-file response')
        if (scenario !== 'legacy') expect(response.requests[0].status === 206, 'Missing initial range')
      }
    })
  }
  for (const scenario of ['changed', 'conflict', 'fallback-changed']) {
    await test('range-' + scenario, async d => {
      const url = await start(d, scenario)
      await until('Changed source rejected', () => $('.lg-reader-failed'))
      const response = await record(d, scenario, url)
      expect(response.full === Number(scenario === 'fallback-changed'), 'Wrong number of full-file responses')
      if (scenario === 'conflict') expect(response.count === 1 && response.requests[0].status === 409, 'Retried 409')
      else expect(response.ranges >= 2, 'Did not verify a second range')
      expect(!all('.lg-page canvas').length && !d.stats.progress.length, 'Exposed changed source')
    })
  }
  await test('range-abort', async d => {
    const url = await start(d, 'abort')
    const before = performance.now()
    while (!(await stats('abort')).requests.length) {
      expect(performance.now() - before < 4000, 'Initial request not sent')
      await frame()
    }
    d.mount({ pdf: 'reader/short-12.pdf', progress: progress('single', 3) })
    await d.waitForVisibleCanvas(3)
    const response = await record(d, 'abort', url)
    expect(response.count === 1 && response.requests[0].aborted, 'Did not cancel previous file')
  })
  for (const scenario of ['live-fallback', 'live-changed', 'live-abort']) {
    await test('range-' + scenario, async d => {
      const url = await start(d, scenario)
      await d.waitForVisibleCanvas(900)
      await d.waitForExact(900, 1.5)
      const change = await fetch('/transport/advance?case=' + scenario, { method: 'POST' })
      expect(change.status === 204, 'Could not advance simulated server')
      await jump(42)
      const before = performance.now()
      for (;;) {
        const { requests, advancedAt } = await stats(scenario)
        if (requests.length > advancedAt) break
        expect(performance.now() - before < 4000, 'Did not read a new segment after opening')
        await frame()
      }
      if (scenario === 'live-fallback') {
        await d.waitForVisibleCanvas(42)
        await d.waitForExact(42, 1.5)
        await until('Recovered content', () => text(42, 'P0042'))
      } else if (scenario === 'live-changed') {
        await until('Changed source interrupted rendering', () => $('.lg-reader-failed')
          || slot(42)?.querySelector('.lg-page-placeholder button'))
        expect(!slot(42)?.querySelector('canvas'), 'Rendered a different document revision')
        const urls = () => d.commands.filter(cmd => cmd === 'document_url').length
        expect(urls() === 1, 'Retried a different revision without reader input')
        const retry = $('.lg-reader-failed .lg-btn') ?? slot(42).querySelector('.lg-page-placeholder button')
        retry.click()
        await until('Re-open a failed document with a fresh URL', () => urls() === 2)
        await d.waitForExact(42, 1.5)
        await until('New revision selectable', () => text(42, 'P0042'))
        d.stats.reopened = urls()
        expect(d.stats.reopened === 2 && !$('.lg-reader-failed'), 'Repeated re-open or stuck in failure')
      } else {
        d.mount({ pdf: 'reader/short-12.pdf', progress: progress('single', 3) })
        await d.waitForVisibleCanvas(3)
      }
      const response = await record(d, scenario, url)
      const { advancedAt } = await stats(scenario)
      response.advancedAt = advancedAt
      expect(response.full === Number(scenario === 'live-fallback'), 'Unexpected complete copy after opening')
      if (scenario === 'live-abort') {
        expect(response.requests.slice(advancedAt).every(request => request.aborted), 'Live range not aborted')
      }
    })
  }
  await burst(test)
}
