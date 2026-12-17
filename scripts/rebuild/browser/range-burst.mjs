import { pdfEngine } from '@subject/pdf-engine'
import { expect, frame, until } from './dom.mjs'

// Observe requests at the fetch boundary, before Chromium applies its own
// HTTP/1 connection cap. Hold each charge until the response body is consumed.
export function monitorRanges(url) {
  const original = globalThis.fetch
  const counters = { count: 0, active: 0, peak: 0, bytes: 0, peakBytes: 0 }
  let active = false
  globalThis.fetch = async (input, init) => {
    const request = () => original.call(globalThis, input, init)
    if (!active || input !== url) return request()
    const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range'))
    expect(range, 'Full fetch inside a range burst')
    const bytes = Number(range[2]) + 1 - Number(range[1])
    counters.count++
    counters.active++
    counters.bytes += bytes
    counters.peak = Math.max(counters.peak, counters.active)
    counters.peakBytes = Math.max(counters.peakBytes, counters.bytes)
    let released = false
    const release = () => {
      if (released) return
      released = true
      counters.active--
      counters.bytes -= bytes
      init.signal?.removeEventListener('abort', release)
    }
    init.signal?.addEventListener('abort', release, { once: true })
    try {
      const response = await request()
      const consume = response.arrayBuffer.bind(response)
      response.arrayBuffer = () => consume().finally(release)
      // Rejected HTTP statuses, validators and malformed byte counts take
      // the cancellation path instead of arrayBuffer(). Charge until then.
      if (response.body) {
        const cancel = response.body.cancel.bind(response.body)
        response.body.cancel = reason => cancel(reason).finally(release)
      } else release()
      return response
    } catch (error) {
      release()
      throw error
    }
  }
  return { start: () => { active = true }, restore: () => { globalThis.fetch = original }, counters }
}

export async function burst(test) {
  for (const abort of [false, true]) {
    const scenario = abort ? 'live-burst-abort' : 'live-burst'
    await test('range-' + scenario, async d => {
      const url = location.origin + '/transport/range-1200.pdf?case=' + scenario
      const stats = async () => (await fetch('/transport/stats?case=' + scenario)).json()
      const { size } = await stats()
      const observer = monitorRanges(url)
      d.cleanup.push(observer.restore)
      d.stats.network = observer.counters
      const handle = await pdfEngine.openDocument({ url, sizeBytes: size, docId: 710 })
      try {
        const advance = await fetch('/transport/advance?case=' + scenario, { method: 'POST' })
        expect(advance.status === 204, 'Could not activate range pressure')
        observer.start()
        const pages = Array.from({ length: 24 }, (_, i) => 32 + i * 47)
        const phases = d.stats.phases = { pages: 0, pageErrors: 0, texts: 0, textErrors: 0 }
        let complete
        void Promise.allSettled(pages.map(async pageNo => {
          const page = await handle.getPage(pageNo).catch(error => { ++phases.pageErrors; throw error })
          ++phases.pages
          const content = await page.getTextContent().catch(error => { ++phases.textErrors; throw error })
          ++phases.texts
          return content.text.includes('P' + String(pageNo).padStart(4, '0'))
        })).then(items => { complete = items })
        await until('Overlapping segment reads', () => observer.counters.peak >= 2)
        if (abort) {
          await frame()
          d.stats.atClose = { ...phases }
          await handle.dispose()
          d.stats.disposed = true
          await frame()
          const { requests, advancedAt } = await stats()
          d.stats.serverAborts = requests.slice(advancedAt).filter(request => request.aborted).length
        }
        await until('All outstanding segments settled', () => complete && !observer.counters.active)
        const { requests, advancedAt } = await stats()
        const segments = requests.slice(advancedAt)
        d.stats.settled = complete.length
        d.stats.rejected = complete.filter(item => item.status === 'rejected').length
        d.stats.serverRequests = segments.length
        expect(observer.counters.peak <= 8, 'More than eight interval requests in flight')
        expect(observer.counters.peakBytes <= 8 * 1024 * 1024, 'More than eight MiB of interval reads active')
        expect(segments.every(r => r.status === 206), 'Unexpected range status')
        if (abort) {
          expect(d.stats.rejected === pages.length, 'Disposed document exposed late text')
          d.stats.canceled = complete.filter(item => item.reason?.code === 'E_CANCELED').length
          expect(d.stats.canceled === pages.length, 'Closing a document returned a non-cancellation error')
          expect(segments.length > 0 && observer.counters.count <= 8 && segments.every(r => r.aborted), 'Queued requests survived closing')
        } else {
          expect(segments.length >= pages.length, 'Insufficient range pressure')
          expect(complete.every(r => r.status === 'fulfilled' && r.value), 'Incorrect text after concurrent reads')
        }
      } finally {
        await handle.dispose()
      }
    })
  }
}
