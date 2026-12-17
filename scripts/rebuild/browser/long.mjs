import { blockedDocument } from './deep-resume.mjs'
import { progress } from './driver.jsx'
import { $, all, currentPage, expect, frame, ink, jump, key, reader, search, select, slot, slots, text, until, visible } from './dom.mjs'

export async function longCases(test) {
  for (const scale of [1.5, 4]) {
    await test('long-document-' + scale, async d => {
      const book = blockedDocument(d.makeCanvas, 12000)
      d.cleanup.push(book.release)
      d.mount({ doc: book.doc, progress: progress('continuous', 11750, scale), observe: true })
      await until('Large document positioned', () => slots().length)
      await frame()
      const host = reader()
      d.stats.position = { page: currentPage(), height: host.scrollHeight, top: host.scrollTop,
        targetY: slot(11750)?.getBoundingClientRect().top, slots: slots().slice(0, 8) }
      await d.waitForVisibleCanvas(11750)
      await d.waitForExact(11750, scale)
      const before = slot(11750).getBoundingClientRect().top
      host.scrollBy(0, 96)
      await frame()
      await frame()
      await frame()
      d.stats.position.localScroll = before - slot(11750).getBoundingClientRect().top
      expect(Math.abs(d.stats.position.localScroll - 96) <= 1, 'Local scroll was scaled with the scrollbar')
      const page = slot(11750).getBoundingClientRect()
      const center = host.getBoundingClientRect().top + host.clientHeight / 2
      const v = (center - page.top) / page.height
      const position = () => {
        const rect = slot(11750).getBoundingClientRect()
        return { scrollTop: host.scrollTop, top: rect.top, height: rect.height, center: host.clientHeight / 2 }
      }
      d.stats.position.before = position()
      key('-')
      await d.waitForExact(11750, scale - 0.1)
      const smaller = slot(11750).getBoundingClientRect()
      d.stats.position.after = position()
      d.stats.position.zoomDrift = smaller.top + v * smaller.height - center
      key('+')
      await d.waitForExact(11750, scale)
      const selected = select(await until('Long page text', () => text(11750, 'PAGE11750')))
      await frame()
      await frame()
      host.scrollTop = 0
      await d.waitForVisibleCanvas(1)
      expect(selected === getSelection().toString(), 'Lost selection in distant pinned page')
      getSelection().removeAllRanges()
      await until('Release distant pin', () => !slot(11750))
      host.scrollTop = (host.scrollHeight - host.clientHeight) / 2
      const middle = await until('Scroll thumb at midpoint', () =>
        Math.abs(currentPage() - 6000) <= 1 && currentPage())
      await d.waitForVisibleCanvas(middle)
      d.stats.position.middle = middle
      await jump(11750)
      await d.waitForVisibleCanvas(11750)
      d.nextPage()
      await d.waitForVisibleCanvas(11751)
      await jump(11999)
      await d.waitForVisibleCanvas(11999)
      host.scrollTop = host.scrollHeight
      await d.waitForVisibleCanvas(12000)
      expect($('[aria-label="下一页"]').disabled, 'Next enabled on last page')
      host.scrollTop = 0
      await d.waitForVisibleCanvas(1)
      expect($('[aria-label="上一页"]').disabled, 'Previous enabled on first page')
      await jump(11750)
      await d.waitForVisibleCanvas(11750)
      await d.waitForExact(11750, scale)
      expect(slots().length <= 6, 'Long document mounted too many slots')
      expect(Math.abs(d.stats.position.zoomDrift) <= 1, 'Lost center while zooming in segmented document')
    })
  }
  await test('real-forward-selection', async d => {
    d.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress(), observe: true })
    await d.waitForVisibleCanvas(900)
    await d.waitForExact(900, 1.5)
    const from = await until('Real selection start', () => text(900, 'DEEPANCHOR'))
    const to = await until('Real selection end', () => text(901, 'P0901'))
    const selection = getSelection()
    selection.setBaseAndExtent(from.firstChild, 0, to.firstChild, to.firstChild.length)
    const before = selection.toString()
    expect(before.includes('DEEPANCHOR') && before.includes('P0901'), 'Missing initial endpoints')
    const describe = () => {
      const content = selection.toString()
      return { length: content.length, loading: content.includes('加载中'), start: content.includes('DEEPANCHOR'),
        lineLengths: content.split('\n').map(line => line.length),
        sameWithoutWhitespace: content.replace(/\s/g, '') === before.replace(/\s/g, ''),
        end: content.includes('P0901'), anchors: [selection.anchorNode, selection.focusNode]
          .map(node => node?.parentElement?.closest('[data-page]')?.dataset.page),
        placeholders: all('.lg-page').filter(el => el.textContent.includes('加载中')).length }
    }
    d.stats.before = describe()
    await frame()
    d.stats.selected = describe()
    key('+')
    await until('Keyboard zoom while selected', () => d.api.scale === 1.6)
    d.stats.zoom = describe()
    await d.waitForExact(900, 1.6)
    await frame()
    d.stats.after = describe()
    expect(!d.stats.before.loading && !d.stats.zoom.loading && !d.stats.after.loading,
      'Loading placeholder leaked into forward selection')
    expect(before === selection.toString(), 'Forward selection changed while zooming')
    selection.removeAllRanges()
  })
  await test('footer-search-cursor', async d => {
    d.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress(), observe: true })
    await d.waitForVisibleCanvas(900)
    key('+')
    await d.waitForExact(900, 1.6)
    const input = await search('END1199')
    const hit = () => slot(1199)?.querySelector('[data-active-hit]')
    await until('Page 1199 footer result', () => visible(hit()) && $('.lg-docsearch').textContent.includes('1/1'))
    await frame()
    await frame()
    d.stats.footer = { page: currentPage(), screenY: hit().getBoundingClientRect().top }
    expect(currentPage() === 1199, 'Search selected following page instead of footer')
    await d.waitForExact(1199, 1.6)
    expect(visible(hit()) && ink(1199, hit()) > 20, 'Footer highlight does not overlay printed text')
    key('Escape', {}, input)
    await until('Search hidden', () => !$('.lg-docsearch'))
    await frame()
    await frame()
    expect(currentPage() === 1199, 'Page changed while dismissing footer search')
    reader().scrollTop = reader().scrollHeight
    await d.waitForVisibleCanvas(1200)
    expect(currentPage() === 1200, 'User navigation could not release search pin')
  })
}

// Optional dense sample generated with --stress. Use the real PDF.js worker
// and HTTP Range for this test, independent of the synthetic positioning gate.
export async function stress(test) {
  await test('real-12000-page-pdf', async d => {
    const data = async () => (await fetch('/transport/stats?case=stress')).json()
    const url = location.origin + '/transport/background-12000.pdf?case=stress'
    const { size } = await data()
    expect(size > 8 * 1024 * 1024, 'Expected a large PDF')
    d.mount({ progress: progress('continuous', 11750, 4), observe: true, ipc: {
      document_url: () => ({ url, sizeBytes: size, pageCount: 12000, fileName: 'background-12000.pdf' }),
    } })
    await d.waitForVisibleCanvas(11750)
    await d.waitForExact(11750, 4)
    await until('Deep real text layer', () => text(11750, 'P11750'))
    const { requests, peak } = await data()
    const bytes = requests.reduce((n, req) => n + req.bytes, 0)
    d.stats.transport = { size, bytes, ranges: requests.length, peak }
    expect(d.stats.distinctAtFirst <= 5, 'Excess initial application requests')
    expect(requests.length > 0 && requests.every(req => req.status === 206), 'Unintended full request')
    reader().scrollTop = reader().scrollHeight
    await d.waitForVisibleCanvas(12000)
    await d.waitForExact(12000, 4)
    await until('Real last page text', () => text(12000, 'P12000'))
    reader().scrollTop = 0
    await d.waitForVisibleCanvas(1)
    await d.waitForExact(1, 4)
    expect(slots().length <= 6, 'Real document mounted too many slots')
    expect(!d.stats.progress.some(n => n < 11750 && n !== 1), 'Wrong progress saved')
  })
  for (const scenario of ['first-retry', 'later-retry', 'permanent', 'replaced']) {
    await test('large-range-' + scenario, async d => {
      const query = '?case=stress-' + scenario
      const url = location.origin + '/transport/background-12000.pdf' + query
      const stats = async () => (await fetch('/transport/stats' + query)).json()
      const { size } = await stats()
      expect(size > 32 * 1024 * 1024, 'Sample does not reach the large-file recovery boundary')
      d.mount({ progress: progress('continuous', 11750, 4), observe: true, ipc: {
        document_url: () => ({ url, sizeBytes: size, pageCount: 12000, fileName: 'background-12000.pdf' }),
      } })
      if (scenario.endsWith('-retry')) {
        await d.waitForVisibleCanvas(11750)
        await d.waitForExact(11750, 4)
        await until('Recovered large document text', () => text(11750, 'P11750'))
      } else {
        await until('Failed large document', () => $('.lg-reader-failed'))
        expect(!all('.lg-page canvas').length && !d.stats.progress.length, 'Exposed partial or replaced document')
      }
      const { requests } = await stats()
      const failed = requests.find(r => r.status === 503)
      expect(failed, 'No failed span was injected')
      const attempts = requests.filter(r => r.start === failed.start && r.end === failed.end)
      d.stats.transport = { count: requests.length, attempts,
        full: requests.filter(r => r.status === 200).length, bytes: requests.reduce((sum, r) => sum + r.bytes, 0) }
      expect(!d.stats.transport.full && requests.every(r => r.status === 206 || r.status === 503),
        'Large file fell back to an unrestricted response')
      expect(attempts.length === 2 && attempts[1].status === (scenario === 'permanent' ? 503 : 206),
        'Expected a single retry of the same byte interval')
    })
  }
}
