import { pdfEngine } from '@subject/pdf-engine'
import { progress } from './driver.jsx'
import { $, covered, expect, frame, ink, reader, search, slot, until, visible, visibleCanvases } from './dom.mjs'
const openReference = pdfEngine.openDocument.bind(pdfEngine)

function comparePixels(actual, reference) {
  let differingPixels = 0
  let maxDelta = 0
  let inkPixels = 0
  let seamDifferences = 0
  for (let i = 0; i < actual.length; i += 4) {
    const d = Math.max(...[0, 1, 2, 3].map(k => Math.abs(actual[i + k] - reference[i + k])))
    if (reference[i + 1] < 240) ++inkPixels
    maxDelta = Math.max(d, maxDelta)
    if (!d) continue
    ++differingPixels
    const x = (i / 4) % 384
    const y = Math.floor(i / (4 * 384))
    if (Math.abs(x - 191.5) < 1 || Math.abs(y - 191.5) < 1) ++seamDifferences
  }
  return { pixels: actual.length / 4, inkPixels, differingPixels, maxDelta, seamDifferences }
}

export async function quality(test) {
  await test('four-tile-intersection', async d => {
    const scale = 1.22
    const ratio = devicePixelRatio
    const pdf = 'reader/poster.pdf'
    d.mount({ pdf, progress: progress('single', 1, scale), observe: true })
    await d.waitForVisibleCanvas(1)
    const options = Array.from({ length: 12 }, (_, i) => {
      const grid = (i + 2) * 500 * scale * ratio
      const seam = Math.round(grid / 1024) * 1024
      return { seam, distance: Math.abs(grid - seam) }
    }).sort((a, b) => a.distance - b.distance)
    const { seam } = options[0]
    const crop = { x: seam - 192, y: seam - 192, w: 384, h: 384 }
    const page = slot(1).getBoundingClientRect()
    reader().scrollBy(page.left + seam / ratio - 400, page.top + seam / ratio - 300)
    await d.waitForExact(1, scale)
    const four = visibleCanvases(1).filter(canvas => {
      const clip = d.draws.get(canvas).clipBox
      return clip.x < seam + 192 && clip.x + clip.w > crop.x
        && clip.y < seam + 192 && clip.y + clip.h > crop.y
    })
    expect(four.length === 4, 'Expected four adjacent tiles')
    const composite = document.createElement('canvas')
    composite.width = composite.height = 384
    const ctx = composite.getContext('2d')
    for (const canvas of four) {
      const clip = d.draws.get(canvas).clipBox
      ctx.drawImage(canvas, clip.x - crop.x, clip.y - crop.y)
    }
    const actual = ctx.getImageData(0, 0, 384, 384).data
    const ref = await openReference({ url: new URL(pdf, location.origin).href, docId: 808 })
    try {
      const handle = await ref.getPage(1)
      const one = await handle.render({ scale, pixelRatio: ratio, clipBox: crop }).promise
      const reference = one.getContext('2d').getImageData(0, 0, 384, 384).data
      const result = comparePixels(actual, reference)
      d.stats.imageComparison = { ...result, seam }
      expect(result.inkPixels >= 100, 'Comparison area is blank')
      expect(result.differingPixels === 0, 'Tiled raster differs from independent render')
    } finally {
      await ref.dispose()
    }
  })

  await test('poster-pan-and-find', async d => {
    const scale = 1.5
    d.mount({ pdf: 'reader/poster.pdf', progress: progress('continuous', 1, scale), observe: true })
    await d.waitForVisibleCanvas(1)
    const el = reader()
    el.scrollTo(el.scrollWidth, el.scrollHeight)
    await d.waitForExact(1, scale)
    expect(el.scrollLeft > 5000 && el.scrollTop > 5000, 'Cannot reach poster corner')
    await search('POSTERGRID')
    await until('Reveal title from bottom right', () => visible($('[data-active-hit]')))
    await d.waitForExact(1, scale)
    await frame()
    expect(covered(1) && ink(1, $('[data-active-hit]')) > 50, 'Original text not under revealed hit')
    expect(el.scrollLeft <= 80, 'Left edge remains unreachable')
  })
}
