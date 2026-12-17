// Separate from the normal matrix. The same image is encoded as a contiguous
// 35 MB stream and a Flate stream. Use independent PDF.js documents and compare
// every pixel of the visible tiles, including their clipped outer edges.
import { pdfEngine } from '@subject/pdf-engine'
import { progress } from './driver.jsx'
import { $, expect, frame, until, visibleCanvases } from './dom.mjs'
import { monitorRanges } from './range-burst.mjs'

const openReference = pdfEngine.openDocument.bind(pdfEngine)
const limit = 8 * 1024 * 1024
const target = r => r.start <= 12 * 1024 * 1024 && r.end > 12 * 1024 * 1024

async function compareScan(d) {
  const ref = await openReference({ url: location.origin + '/extra/scan-35mp.pdf', docId: 9001 })
  const result = d.stats.comparison = { tiles: 0, pixels: 0, ink: 0, differences: 0 }
  try {
    const page = await ref.getPage(1)
    const rgba = c => c.getContext('2d').getImageData(0, 0, c.width, c.height).data
    for (const canvas of visibleCanvases(1)) {
      const { scale, pixelRatio, clipBox } = d.draws.get(canvas)
      const other = await page.render({ scale, pixelRatio, clipBox }).promise
      expect(other.width === canvas.width && other.height === canvas.height, 'Mismatched scan geometry')
      const actual = rgba(canvas), expected = rgba(other)
      const a = new Uint32Array(actual.buffer), b = new Uint32Array(expected.buffer)
      ++result.tiles
      result.pixels += a.length
      for (let i = 0; i < a.length; ++i) {
        if (a[i] !== b[i]) ++result.differences
        if (expected[4 * i + 1] < 160 && expected[4 * i + 3]) ++result.ink
      }
      other.width = other.height = 0
    }
  } finally {
    await ref.dispose()
  }
  expect(result.ink > 1000 && !result.differences, 'Raw and Flate scans produced different or empty images')
}

export async function raw(test) {
  for (const scenario of ['normal', 'retry', 'short', 'permanent', 'replaced', 'double', 'abort']) {
    await test('raw-' + scenario, async d => {
      const query = '?case=raw-' + scenario
      const url = location.origin + '/transport/raw-35mp.pdf' + query
      const report = async () => (await fetch('/transport/stats' + query)).json()
      const { size } = await report()
      expect(size > 32 * 1024 * 1024, 'Raw scan must exceed the full-file fallback limit')
      const observer = monitorRanges(url)
      d.cleanup.push(observer.restore)
      const network = d.stats.network = observer.counters
      observer.start()
      d.mount({ progress: progress('single', 1, 1.5), observe: true, ipc: {
        document_url: () => ({ url, sizeBytes: size, pageCount: 1, fileName: 'raw-35mp.pdf' }),
      } })
      const success = ['normal', 'retry', 'short'].includes(scenario)
      if (success) {
        await d.waitForVisibleCanvas(1)
        await d.waitForExact(1, 1.5)
      } else if (scenario === 'abort') {
        const start = performance.now()
        while (!(await report()).requests.some(target)) {
          expect(performance.now() - start < 8000, 'Did not reach the held scan segment')
          await frame()
        }
        d.mount({ pdf: 'reader/short-12.pdf', documentId: 8, progress: { ...progress('single', 3), documentId: 8 },
          observe: true })
        await d.waitForVisibleCanvas(3)
        await d.waitForExact(3, 1.5)
        expect(!visibleCanvases(1).length, 'Old scan appeared after switch')
      } else {
        await until('Scan failed visibly', () => $('.lg-reader-failed') || $('.lg-page-placeholder button'))
        expect(!$('.lg-page canvas'), 'Exposed a partial or changed image')
      }
      await until('All scan intervals released', () => !network.active)
      const { requests, peak } = await report()
      const attempts = requests.filter(target)
      const bytes = requests.reduce((sum, r) => sum + r.bytes, 0)
      d.stats.transport = { size, bytes, peak, requests }
      expect(network.count > 0 && !network.bytes && network.peakBytes <= limit && network.peak <= 8,
        'Concurrent scan fetches exceeded eight requests or eight MiB')
      expect(requests.every(r => [206, 503].includes(r.status) && r.end > r.start && r.end - r.start <= limit),
        'Unexpected unbounded scan request')
      if (scenario === 'double') {
        const errors = requests.filter(r => r.status === 503)
        const spans = errors.map(r => requests.filter(x => x.start === r.start && x.end === r.end))
        expect(errors.length === 2 && errors[0].start !== errors[1].start, 'Need two disjoint segment failures')
        expect(spans[0].length === 2 && spans[0][1].status === 206 && spans[1].length === 1,
          'Expected a single retry shared by the entire image request')
        return
      }
      expect(attempts.length === (['normal', 'abort'].includes(scenario) ? 1 : 2), 'Wrong retry count at image midpoint')
      const [first, retry] = attempts
      if (scenario === 'abort') {
        const held = requests.filter(r => !r.bytes)
        expect(first.aborted && held.every(r => r.aborted), 'Held scan request survived switching books')
      }
      if (retry) {
        expect(first.start === retry.start && first.end === retry.end, 'Retried a different byte range')
        expect(scenario === 'short' ? first.bytes === first.end - first.start - 1 : first.status === 503,
          'Missing injected scan failure')
        expect(retry.status === (scenario === 'permanent' ? 503 : 206), 'Unexpected retry result')
      }
      if (success) {
        // A short 206 counts as a failed attempt. All other response bytes
        // must partition the original document exactly, with no rereads.
        const parts = requests.filter(r => r.status === 206 && r.bytes === r.end - r.start)
        let end = 0
        for (const r of parts.sort((a, b) => a.start - b.start)) {
          expect(!r.aborted && r.start === end, 'Repeated or missing scan bytes')
          end = r.end
        }
        expect(end === size, 'Incomplete image stream')
        await compareScan(d)
      }
    })
  }
}
