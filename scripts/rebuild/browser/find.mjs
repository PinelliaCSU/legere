import { fixture, progress } from './driver.jsx'
import { $, all, click, currentPage, elapsed, enter, expect, frame, ink, jump, key, search, slot, text, until, visible } from './dom.mjs'

async function hit(page, timeout) {
  return until('Active hit on ' + page, () => {
    const el = slot(page)?.querySelector('[data-active-hit]')
    return visible(el) && el
  }, undefined, timeout)
}
const searchFinished = () => !$('.lg-docsearch')?.textContent.includes('搜索中')
const finished = () => until('Complete scan', searchFinished, undefined, 20_000)

export async function find(test) {
  for (const extension of ['md', 'txt']) {
    await test('shared-reader-controls-' + extension, async d => {
      const pages = ['# 第一页\n\nCOMMONMARK', '第二页\n\nCOMMONMARK COMMONMARK']
      d.mount({ ipc: {
        document_url: () => ({ fileName: 'notes.' + extension, sizeBytes: 100, pageCount: 2 }),
        document_text: () => pages,
      } })
      await until('Text reader is ready', () => currentPage() === 1)
      expect(d.commands.filter(command => command === 'progress_get').length === 1,
        'Opening a text document should reuse the initial progress request')
      const fullWidth = $('.lg-reader').clientWidth
      const input = await search('COMMONMARK')
      await until('Shared search panel and highlighted excerpt', () =>
        $('.lg-reader.has-find-panel').clientWidth < fullWidth &&
        $('.lg-docsearch-list [aria-current="true"] mark')?.textContent === 'COMMONMARK')
      const panel = $('.lg-docsearch')
      expect(panel.getBoundingClientRect().right === innerWidth, 'Text search is not docked to the right')
      key('Enter', {}, input)
      await until('Next occurrence advances to page two', () =>
        currentPage() === 2 && $('.lg-find-meter')?.textContent === '2/3 处' && $('[data-text-current]'))
      key('Enter', { shiftKey: true }, input)
      await until('Shift+Enter goes back to page one', () => currentPage() === 1)
      click('.lg-docsearch [aria-label="收起搜索结果"]')
      await until('Compact mode restores document width', () =>
        $('.lg-docsearch.is-compact') && $('.lg-reader').clientWidth === fullWidth)
      key('Escape', {}, input)
      await until('Search closes and clears highlights', () => !$('.lg-docsearch') && !$('[data-text-current]'))
      expect(extension === 'txt' || !!$('.lg-md-preview h1'), 'Closing search did not restore the Markdown preview')
      await jump(2)
      await until('Jump uses the common page capsule', () => currentPage() === 2 && !$('.lg-reader-menu'))
      key('PageUp')
      await until('PageUp goes back', () => currentPage() === 1)
      key('b')
      await until('B opens the shared bookmark drawer', () => $('.lg-drawer'))
      key('f', { ctrlKey: true })
      await until('Search replaces the bookmark drawer', () => $('.lg-docsearch') && !$('.lg-drawer'))
    })
  }
  await test('offscreen-deep-find', async d => {
    d.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress('continuous', 1, 1.5), observe: true })
    await d.waitForVisibleCanvas(1)
    const t = performance.now()
    const input = await search('DEEPANCHOR')
    const highlight = await hit(900, 20_000)
    const firstHitMs = elapsed(t)
    await d.waitForVisibleCanvas(900)
    await d.waitForExact(900, 1.5)
    const selected = await d.selectAndCopy(900)
    expect(selected.includes('DEEPANCHOR'), 'Find result not selectable')
    expect(ink(900, highlight, true) > 100, 'Highlight misses actual title')
    await finished()
    expect($('.lg-docsearch').textContent.includes('1/1'), 'Expected exactly one match')
    const completeMs = elapsed(t)
    key('Escape', {}, input)
    await until('Close search', () => !$('.lg-docsearch') && !$('[data-active-hit]'))
    expect(currentPage() === 900, 'Closing find moved away from result')
    return { firstHitMs, completeMs }
  })
  for (const page of [899, 902]) {
    await test('rotation-' + page, async d => {
      d.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress('single', page, 0.95), observe: true })
      await d.waitForVisibleCanvas(page)
      const token = 'P0' + page
      await search(token)
      const highlight = await hit(page)
      await d.waitForExact(page, 0.95)
      const title = await until('Rotated title', () => text(page, token))
      const titlePixels = ink(page, title)
      const highlightPixels = ink(page, highlight)
      expect(titlePixels > 5 && highlightPixels > 5, 'Misaligned rotated text/highlight (' + [titlePixels, highlightPixels] + ')')
      return { titlePixels, highlightPixels }
    })
  }
  await test('find-ime-cycle', async d => {
    d.mount({ pdf: 'reader/short-12.pdf', progress: progress('single', 4, 1.5) })
    await d.waitForVisibleCanvas(4)
    key('f', { ctrlKey: true })
    const input = await until('Focused input', () => $('.lg-docsearch input') === document.activeElement && document.activeElement)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'COMMONMARK')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    key('Enter', { isComposing: true }, input)
    await frame()
    expect(!$('[data-active-hit]') && searchFinished(), 'IME submitted a query')
    key('Enter', {}, input)
    await hit(4)
    await finished()
    expect($('.lg-docsearch').textContent.includes('/12'), 'Missing short-book matches')
    const list = $('.lg-docsearch-list')
    const excerpt = await until('Highlighted excerpt', () => list.querySelector('[aria-current="true"] mark'))
    expect(excerpt.textContent === 'COMMONMARK', 'Excerpt did not highlight the matched word')
    const selected = getComputedStyle(excerpt.closest('button'))
    expect(selected.borderLeftWidth === '0px' && selected.boxShadow === 'none', 'Unexpected result accent stripe')
    const reader = $('.lg-reader')
    expect(list.scrollWidth === list.clientWidth &&
      reader.getBoundingClientRect().right <= $('.lg-docsearch').getBoundingClientRect().left + 1,
      'Search panel overlapped reader or horizontally clipped results')
    const width = reader.clientWidth
    click('.lg-docsearch [aria-label="收起搜索结果"]')
    await until('Compact find bar', () => !$('.lg-docsearch-list') && reader.clientWidth > width)
    await hit(4)
    click('.lg-docsearch [aria-label="展开搜索结果"]')
    await until('Restored active result', () => $('.lg-docsearch-list [aria-current="true"] mark'))
    await hit(4)
    expect(document.activeElement === input && input.value === 'COMMONMARK', 'Folding reset the search')
    reader.focus()
    key('f', { ctrlKey: true }, reader)
    expect(document.activeElement === input && input.selectionEnd === input.value.length, 'Ctrl+F did not refocus')
    key('Enter', {}, input)
    await hit(5)
    key('Enter', { shiftKey: true }, input)
    await hit(4)
    key('Enter', { shiftKey: true }, input)
    await hit(3)
    enter(input, 'missingword')
    await until('No matches', () => $('.lg-docsearch')?.textContent.includes('未找到'))
    expect(!$('[data-active-hit]'), 'Previous word remained highlighted')
    enter(input, 'COMMONMARK')
    await hit(3)
    key('Escape', {}, input)
    await until('Input dismissed', () => !$('.lg-docsearch'))
    expect(!!$('.lg-reader'), 'Escape closed the document')
  })
  await test('first-hit-before-tail-and-cancel', async d => {
    const source = fixture()
    source.release()
    const late = Promise.withResolvers()
    d.cleanup.push(late.resolve)
    const getPage = source.doc.getPage.bind(source.doc)
    let blocked = false
    source.doc.getPage = async n => {
      const page = await getPage(n)
      if (n === 98) {
        const getText = page.getTextContent.bind(page)
        page.getTextContent = async () => {
          blocked = true
          await late.promise
          return getText()
        }
      }
      return page
    }
    d.mount({ doc: source.doc, progress: progress('continuous', 1, 1.5) })
    await d.waitForVisibleCanvas(1)
    const input = await search('PAGE97')
    await hit(97)
    await until('Incomplete tail', () => blocked)
    expect(!searchFinished(), 'Tail gate was bypassed')
    key('Escape', {}, input)
    await until('Stopped scan', () => !$('.lg-docsearch'))
    const before = source.texts.length
    late.resolve()
    await frame()
    await frame()
    expect(source.texts.length <= before + 1, 'Continued scanning after cancellation')
    expect(!$('[data-active-hit]'), 'Canceled hit reappeared')
  })
  await test('outline-and-bookmarks', async d => {
    d.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress('single', 900) })
    await d.waitForVisibleCanvas(900)
    key('b')
    click(await until('Bookmark menu', () => $('.lg-drawer[aria-label="书签"] .lg-btn-primary')))
    await until('Saved bookmark', () => $('.lg-bookmark-go'))
    expect(d.bookmarks[0]?.pageNo === 900, 'Wrong bookmark page')
    key('Escape')
    click('.lg-reader-menu-btn')
    click(await until('Outline available', () => all('.lg-reader-menu-item').find(el => el.textContent.includes('目录'))))
    click(await until('Outline destination', () => all('.lg-outline li button').find(el => el.textContent.includes('Jump 901'))))
    await d.waitForVisibleCanvas(901)
    if ($('.lg-outline')) key('Escape')
    await frame()
    key('b')
    click(await until('Bookmark destination', () => $('.lg-bookmark-go')))
    await d.waitForVisibleCanvas(900)
  })
}
