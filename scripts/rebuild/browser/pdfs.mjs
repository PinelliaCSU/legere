import { progress } from './driver.jsx'
import { $, all, click, expect, frame, ink, key, search, select, slot, text, until, visible } from './dom.mjs'

export async function pdfs(test) {
  for (const [name, token] of [['zh', '中文'], ['ja', '日本語'], ['ko', '한국어']]) {
    await test('cjk-' + name, async d => {
      d.mount({ pdf: 'fixtures/pdf/cjk-' + name + '-ucs2.pdf', progress: null })
      await d.waitForVisibleCanvas(1)
      const title = await until('CJK text', () => text(1, token))
      expect(visible(title) && select(title).includes(token), 'CJK title not selectable')
      await search(token)
      await until('CJK highlight', () => visible($('[data-active-hit]')))
    })
  }
  await test('two-columns-deep-outline', async d => {
    d.mount({ pdf: 'extra/columns.pdf', progress: progress('single', 1, 1) })
    await d.waitForVisibleCanvas(1)
    const a = await until('Left column', () => text(1, '中文第一栏'))
    const b = await until('Right column', () => text(1, '中文第二栏'))
    expect(a.getBoundingClientRect().right < b.getBoundingClientRect().left, 'Overlapping columns')
    const input = await search('跨行搜索')
    await until('Highlights on both lines', () => all('[data-active-hit]').length === 2
      && all('[data-active-hit]').every(visible))
    key('Escape', {}, input)
    await until('Dismiss query', () => !$('.lg-docsearch'))
    key('t')
    const nodes = await until('Deep outline', () => {
      const items = all('.lg-outline li button')
      return items.length === 64 && items
    })
    expect(nodes.at(-1).textContent.includes('Level 64'), 'Missing deepest outline entry')
    click(nodes.at(-1))
    await d.waitForVisibleCanvas(2)
  })
  for (const [name, file] of [['scan-35mp', 'extra/scan-35mp.pdf'], ['scan-jpeg', 'fixtures/pdf/scanned-jpeg.pdf']]) {
    await test(name, async d => {
      d.mount({ pdf: file, progress: progress('single', 1, 1.5), observe: true })
      await d.waitForVisibleCanvas(1)
      await d.waitForExact(1, 1.5)
      if (name === 'scan-35mp') expect(ink(1, slot(1)) > 1000, 'No decoded scan pixels')
      await search('NOHIT')
      await until('Empty search', () => $('.lg-docsearch')?.textContent.includes('未找到'))
      expect(!$('.lg-text-layer'), 'Empty scan has selectable DOM')
    })
  }
  for (const [name, file, expected] of [
    ['corrupt', 'extra/broken.pdf', '已损坏'],
    ['password', 'fixtures/pdf/encrypted-rc4-user-password.pdf', '密码保护'],
  ]) {
    await test(name, async d => {
      d.mount({ pdf: file, progress: null })
      const prompt = await until('Open failure', () => $('.lg-reader-failed'))
      expect(prompt.textContent.includes(expected), 'Incorrect open failure ' + prompt.textContent)
      expect(!$('.lg-page canvas') && !d.stats.progress.length, 'Failed document leaked content')
      await frame()
    })
  }
  await test('empty-password', async d => {
    d.mount({ pdf: 'fixtures/pdf/encrypted-rc4-empty-user-password.pdf', progress: null })
    await d.waitForVisibleCanvas(1)
  })
}
