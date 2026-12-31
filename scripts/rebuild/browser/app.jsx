import { createRoot } from 'react-dom/client'
import { StrictMode } from 'react'
import { emit } from '@tauri-apps/api/event'
import App from '@subject/App'
import { pdfEngine } from '@subject/pdf-engine'
import { useAppStore } from '@subject/workspace/router'
import { $, all, click, currentPage, enter, expect, frame, key, reader, search, slot, until, visible, visibleCanvases } from './dom.mjs'
import { library } from './library-data.mjs'

const button = (scope, title) => all(scope + ' button').find(el => el.textContent.trim() === title)
const navigate = title => click(button('.lg-nav', title))
const selectedBook = () => $('.lg-spine.is-focused')?.dataset.documentId
const toPage = n => until('App reading page ' + n, () => currentPage() === n && visibleCanvases(n).length)
const globals = () => $('.lg-overlay input')
const globalResult = () => $('.lg-search-results li button')
const historyBook = () => $('.lg-history-panel li button')
const folderNamed = name => all('[data-folder-row]').find(row => row.title === name)
const activeFolder = () => $('.lg-tree-row.is-active')
const firstBook = () => $('.lg-doc-list button')?.dataset.documentId
async function selectLastShelf() {
  const next = () => $('.lg-tree nav [aria-label="下一页"]')
  for (const shelf of ['shelf-51', 'shelf-106']) {
    click(await until('Directory next page', () => next() && !next().disabled && next()))
    await until('Page containing ' + shelf, () => folderNamed(shelf))
  }
  click(folderNamed('shelf-106'))
  await until('Scoped to shelf 106', () => firstBook() === '1996')
}

export function launch(d, activeDocumentId, shelfSize) {
  const data = library(activeDocumentId, shelfSize)
  useAppStore.setState(useAppStore.getInitialState(), true)
  const root = createRoot($('#root'))
  root.render(<StrictMode><App /></StrictMode>)
  d.cleanup.push(() => { data.stale.resolve(); root.unmount() })
  return data
}

export async function modalCases(test) {
  await test('paused-add-root-error', async d => {
    const db = launch(d)
    db.replies.library_pick_folder = () => '/example/new-shelf'
    db.replies.library_root_add = async () => {
      throw { code: 'E_INVALID_ARG', message: '路径重叠', retriable: false }
    }
    await until('Home before failed root add', () => selectedBook() === '1')
    navigate('文献库')
    const pause = () => button('.lg-library-toolbar', '暂停索引')
    click(await until('Manual pause', () => pause() && !pause().disabled && pause()))
    await until('Pending index paused', () => db.index.manualPaused)
    const status = () => $('.lg-status')?.textContent ?? ''
    await emit('index://progress', { ...db.index })
    await until('Paused progress', () => status().includes('已暂停') && status().includes('1929/2004'))
    click(await until('Add root while paused', () => $('[data-add-root]')))
    await until('Rejected add', () => db.commands.some(([cmd]) => cmd === 'library_root_add'))
    await frame()
    await frame()
    const hasError = value => value.includes('添加失败') && value.includes('路径重叠') && value.includes('已暂停')
    d.stats.before = status()
    const changed = { ...db.index, documentsIndexed: 1930, documentsPending: 74, queued: 73 }
    await emit('index://progress', changed)
    await until('Updated paused progress', () => status().includes('1930/2004'))
    d.stats.after = status()
    expect(hasError(d.stats.before) && d.stats.before.includes('1929/2004'),
      'Index progress hid the failed root addition')
    expect(hasError(d.stats.after), 'New progress erased the failed root addition')
    db.replies.library_root_add = () => ({ id: 3, displayName: 'Third root' })
    db.replies.library_scan_now = async () => { throw { code: 'E_IO', message: '扫描失败', retriable: true } }
    click('[data-add-root]')
    await until('Registered root with failed scan', () => status().includes('已加入') && status().includes('扫描未完成'))
    d.stats.afterScan = status()
    expect(d.stats.afterScan.includes('1930/2004') && !d.stats.afterScan.includes('路径重叠'),
      'New scan outcome failed to replace the previous message')
  })
  const open = async () => {
    key('k', { ctrlKey: true }, document.activeElement)
    return until('Global query focused', () => globals() && globals() === document.activeElement && globals())
  }
  await test('reader-modal-blur', async d => {
    launch(d, 1)
    await toPage(3)
    const input = await open()
    enter(input, 'COMMONMARK')
    await until('Multiple result pages', () => $('nav[aria-label="检索分页"]') && all('.lg-search-results > li').length === 20)
    input.blur()
    key('ArrowRight', {}, document.body)
    await frame()
    await frame()
    d.stats.afterArrow = currentPage()
    key('Escape', {}, document.body)
    await frame()
    await frame()
    d.stats.afterEscape = { page: currentPage(), query: !!globals(), reader: !!reader() }
    expect(d.stats.afterArrow === 3, 'Arrow leaked through the query into the reader')
    expect(currentPage() === 3 && !globals() && !!reader(), 'Escape closed more than the active dialog')
  })
  await test('home-modal-blur', async d => {
    launch(d)
    await until('Home for modal', () => selectedBook() === '1')
    const input = await open()
    input.blur()
    key('Enter', {}, document.body)
    await frame()
    await frame()
    d.stats.book = useAppStore.getState().activeDocumentId
    expect(globals() && !reader() && !d.stats.book, 'Enter opened a book behind the modal')
  })
  await test('removed-root-search', async d => {
    const db = launch(d)
    await until('Home before removal', () => selectedBook() === '1')
    const input = await open()
    enter(input, 'DEEPANCHOR')
    await until('Initial search result', () => $('.lg-search-results [data-document-id="1"]'))
    key('Escape', {}, input)
    await until('Closed search', () => !globals())
    db.roots.splice(0, 1)
    await emit('library://changed', { rootId: 1, kinds: ['removed'], documentIds: [1, 2] })
    await frame()
    await frame()
    const reopened = await open()
    await frame()
    await frame()
    d.stats.staleResults = all('.lg-search-results > li').length
    d.stats.searchCalls = db.commands.filter(([name]) => name === 'search_global').length
    expect(reopened.value === 'DEEPANCHOR', 'Removal cleared the typed query')
    expect(!d.stats.staleResults && d.stats.searchCalls === 1, 'Reopened stale root results or submitted automatically')
  })
  for (const [kind, label] of [['replace', '替换'], ['remove', '移除']]) {
    await test('pending-root-' + kind, async d => {
      const db = launch(d, undefined, 19)
      const gate = Promise.withResolvers()
      d.cleanup.push(gate.resolve)
      const target = db.roots[0]
      const original = target.path
      const replacement = '/example/replacement'
      const cmd = 'library_root_' + kind
      for (const item of db.roots) item.displayName = 'Same name'
      db.replies.library_pick_folder = () => replacement
      db.replies.library_scan_now = () => ({ scanned: 3, incompleteRoots: 0, settling: 0 })
      db.replies[cmd] = async args => {
        await gate.promise
        if (kind === 'remove') db.roots.splice(0, 1)
        else target.path = args.path
        return { ...target }
      }
      await until('Home before opening root modal', () => selectedBook() === '1')
      navigate('文献库')
      const action = await until('First root action', () => button('.lg-root-actions', label))
      await selectLastShelf()
      expect(all('.lg-root-name').filter(el => el.textContent === 'Same name').length === 2,
        'Fixture did not contain duplicate root names')
      action.focus()
      click(action)
      const overlay = await until('Root dialog', () => $('.lg-overlay[aria-label="' + label + '文献库"]'))
      await frame()
      const primary = overlay.querySelector('.lg-dialog-actions .lg-btn-primary')
      const cancel = button('.lg-dialog-actions', '取消')
      const observed = d.stats.modal = { oldPath: overlay.textContent.includes(original),
        initialFocus: overlay.contains(document.activeElement) }
      if (kind === 'replace') {
        const pick = button('.lg-dialog', '选择文件夹…')
        observed.safeDefault = document.activeElement === pick
        click(pick)
        await until('New path selected', () => !primary.disabled && overlay.textContent.includes(replacement))
      } else {
        observed.safeDefault = document.activeElement === cancel
      }
      primary.focus()
      click(primary)
      await until('Waiting for root operation', () => db.commands.some(([name]) => name === cmd))
      await frame()
      observed.disabled = primary.disabled && cancel.disabled
      const busy = () => overlay.isConnected && !$('.lg-overlay[aria-label="检索全部文献"]')
      observed.tabStopped = !key('Tab', {}, document.activeElement)
      await frame()
      observed.inside = overlay.contains(document.activeElement)
      key('k', { ctrlKey: true }, document.activeElement)
      await frame()
      observed.ctrlK = busy()
      key('Escape', {}, document.activeElement)
      await frame()
      observed.escape = busy()
      cancel.click()
      await frame()
      observed.cancel = busy()
      gate.resolve()
      await frame()
      await frame()
      const requests = db.commands.filter(([name]) => name === cmd)
      expect(requests.length === 1 && requests[0][1].id === target.id, 'Wrong root or duplicate operation')
      if (kind === 'replace') expect(requests[0][1].path === replacement, 'Wrong new folder')
      expect(observed.oldPath, 'Missing original root path')
      expect(observed.safeDefault && observed.initialFocus, 'Dialog lacks a safe initial focus')
      expect(observed.disabled && observed.cancel && observed.ctrlK && observed.escape, 'Pending operation escaped the modal')
      expect(observed.tabStopped && observed.inside, 'Tab escaped a busy dialog')
      await until('Finished operation', () => !overlay.isConnected && !globals())
      await until('Library root list updated', () => kind === 'replace'
        ? $('.lg-root-path')?.textContent === replacement : all('.lg-root-name').length === 1)
      const focus = document.activeElement
      observed.returned = kind === 'replace' ? focus === action :
        !!focus?.closest('.lg-root-actions') || focus?.textContent.trim() === '添加文献库'
      expect(observed.returned, 'No usable focus after completing a root change')
      await until('Drop old root scope', () => activeFolder()?.textContent.includes('全部文献') && firstBook() === '1')
      if (kind === 'replace') {
        await until('New path starts on first directory page', () => $('.lg-tree nav span')?.textContent === '1 / 3')
      }
      expect(!folderNamed('shelf-106'), 'Old directory page outlived its root')
    })
  }
}

export async function appCases(test) {
  await test('home-and-settings', async d => {
    const { settings } = launch(d)
    await until('Shelf focus', () => selectedBook() === '1' && $('.lg-home-pattern svg'))
    await frame()
    expect(all('.lg-spine').length > 1 && all('.lg-spine').length < 100, 'Shelf is empty or unbounded')
    const pattern = $('.lg-home-pattern svg').innerHTML
    key('ArrowRight')
    await until('Rotate with keyboard', () => selectedBook() === '2')
    expect($('.lg-home-pattern svg').innerHTML !== pattern, 'Home pattern did not change')
    $('.lg-home').dispatchEvent(new WheelEvent('wheel', { deltaY: -10, bubbles: true, cancelable: true }))
    await until('Rotate with wheel', () => selectedBook() === '1')
    for (const [type, clientX] of [['pointerdown', 300], ['pointermove', 250], ['pointerup', 250]]) {
      $('.lg-home').dispatchEvent(new PointerEvent(type, { clientX, bubbles: true }))
    }
    await until('Rotate with drag', () => selectedBook() === '2')
    navigate('设置')
    await until('Settings', () => $('#home-pattern'))
    for (const theme of ['dark', 'paper', 'light']) {
      click(button('.lg-settings', theme))
      await until('Theme ' + theme, () => document.documentElement.dataset.theme === theme
        && settings['ui.theme'] === JSON.stringify(theme))
    }
    click(button('.lg-settings [aria-labelledby="ui-font-label"]', '115%'))
    await until('Font scale', () => document.documentElement.style.fontSize === '115%')
    click('#home-pattern')
    navigate('主页')
    await until('Hide pattern', () => !$('.lg-home-pattern') && !!$('.lg-nav .is-active'))
    expect(selectedBook() === '2', 'Shelf focus lost when leaving settings')
    navigate('设置')
    await until('Settings again', () => $('#home-pattern'))
    click('#home-pattern')
    click(button('.lg-settings [aria-labelledby="ui-font-label"]', '100%'))
    navigate('主页')
    await until('Restore pattern', () => $('.lg-home-pattern svg'))
    expect(settings['ui.homePattern'] === 'true', 'Setting not persisted')
  })

  await test('app-shell', async d => {
    const db = launch(d)
    await until('Recent books', () => selectedBook() === '1')
    await frame()
    await emit('index://progress', db.index)
    key('ArrowRight')
    await until('Select second book', () => selectedBook() === '2')
    click('.lg-shelf-title')
    await toPage(4)
    key('k', { ctrlKey: true })
    const input = await until('Global search while reading', globals)
    enter(input, 'STALE')
    await until('Pending first query', () => db.commands.some(([cmd, args]) =>
      cmd === 'search_global' && args.params.query === 'STALE'))
    enter(input, 'DEEPANCHOR')
    await until('New query', () => globalResult()?.textContent.includes('900'))
    db.stale.resolve()
    await frame()
    await frame()
    expect(globalResult().textContent.includes('900'), 'Slow result overwrote newer query')
    click(globalResult())
    await toPage(900)
    expect(!globals(), 'Global search overlay still open')
    expect((await d.selectAndCopy(900)).includes('DEEPANCHOR'), 'Cannot select at global hit')
    getSelection().removeAllRanges()
    const local = await search('P0901')
    await until('Local search', () => visible(slot(901)?.querySelector('[data-active-hit]')))
    await toPage(901)
    key('Escape', {}, local)
    await until('Return to reading', () => !$('.lg-docsearch') && reader())
    for (let i = 0; i < 30; ++i) {
      reader().dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true,
        ctrlKey: true, clientX: 300, clientY: 200, deltaY: -1 }))
      await frame()
    }
    await until('Index yield command', () => db.pauses.some(p => p.paused))
    reader().scrollLeft = 180
    await frame()
    await frame()
    expect(Math.abs(reader().scrollLeft - 180) < 1, 'Horizontal movement lost')
    await until('Resume index', () => db.pauses.at(-1)?.paused === false)
    key('b')
    click(await until('Open bookmarks', () => $('.lg-drawer[aria-label="书签"] .lg-btn-primary')))
    await until('Added bookmark', () => db.bookmarks[0]?.pageNo === 901 && $('.lg-bookmark-go'))
    key('Escape')
    click('[aria-label="阅读历史"]')
    click(await until('Switch to short book', historyBook))
    await toPage(4)
    expect(db.saved.get(1)?.pageNo === 901, 'Missing progress on history switch')
    click('[aria-label="阅读历史"]')
    click(await until('Return through history', historyBook))
    await toPage(901)
    click('.lg-reader-back')
    await until('Return to home', () => !reader() && $('.lg-shelf-title'))
    expect(db.settings['reader.lastDocumentId'] === '', 'Home did not clear active document')
    click(await until('Continue from home', () => $('.lg-lastread button')))
    await toPage(901)
    return { pauses: db.pauses.map(p => p.paused), bookmarks: db.bookmarks.length, savedPage: db.saved.get(1).pageNo }
  })

  await test('automatic-resume', async d => {
    const db = launch(d, 1)
    await toPage(3)
    expect(!db.commands.some(([cmd]) => cmd === 'document_list'), 'Startup fetched whole library')
    key('Escape')
    await until('Reader exits', () => !reader() && $('.lg-shelf-title'))
  })

  await test('home-search-return-focus', async d => {
    const db = launch(d)
    await until('Home ready', () => selectedBook() === '1')
    await frame()
    key('ArrowRight')
    await until('Focus second spine', () => selectedBook() === '2')
    const title = $('.lg-shelf-title')
    title.focus()
    const open = async () => {
      key('k', { ctrlKey: true }, title)
      return until('Global search owns focus', () => globals() === document.activeElement && globals())
    }
    key('Escape', {}, await open())
    await until('Restore title after cancel', () => !globals() && document.activeElement === title)
    expect(selectedBook() === '2', 'Overlay changed the selected book')
    enter(await open(), 'DEEPANCHOR')
    const hit = await until('Hit in first book', () =>
      $('.lg-search-results > li[data-document-id="1"] button'))
    hit.focus()
    click(hit)
    await toPage(900)
    expect(useAppStore.getState().activeDocumentId === 1, 'Opened wrong book from home search')
    expect(!globals() && !$('.lg-docsearch'), 'Search overlay covered the current page')
    key('Escape')
    await until('Return to original home title', () => !reader() && selectedBook() === '2'
      && document.activeElement === $('.lg-shelf-title'))
    await until('Save hit page', () => db.saved.get(1)?.pageNo === 900)
    expect($('.lg-shelf-title').dataset.documentId === '2', 'Keyboard focus belongs to a different book')
    expect(db.settings['reader.lastDocumentId'] === '', 'Exit from search did not clear active book')
    return { homeId: Number(selectedBook()), openedId: 1, savedPage: db.saved.get(1).pageNo }
  })

  await test('reader-catalog-and-comparison', async d => {
    launch(d)
    const left = () => $('.lg-reader-pane[aria-label="左侧文档"]')
    const right = () => $('.lg-reader-pane[aria-label="右侧文档"]')
    const page = pane => pane?.querySelector('.lg-page-capsule b')?.textContent
    const dockMenu = async (pane, label) => {
      click(pane.querySelector('.lg-reader-menu-btn'))
      click(await until(label, () => [...pane.querySelectorAll('.lg-reader-menu button')]
        .find(button => button.textContent === label)))
    }
    await until('Home book', () => $('.lg-shelf-title'))
    click('.lg-shelf-title')
    await until('Left reader opens', () => page(left()) === '3')
    const leftReader = left().querySelector('.lg-reader')
    leftReader.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 180 }))
    const catalog = await until('Reader context menu', () => left().querySelector('[aria-keyshortcuts="Control+O"]'))
    click(catalog)
    await until('Catalog reuses the folder tree', () => $('[role="dialog"] .lg-tree [data-folder-row]'))
    key('Escape', {}, document.activeElement)
    await until('Cancel leaves the left document open', () => !$('[role="dialog"]') && left().querySelector('.lg-reader') === leftReader)
    await dockMenu(left(), '左右并排阅读')
    const rightBook = await until('Right-side document picker', () => $('[role="dialog"] [data-document-id="2"]'))
    expect($('[role="dialog"] [data-document-id="1"]').disabled, 'Left document could be opened twice')
    click(rightBook)
    await until('Right reader opens at saved page', () => page(right()) === '4')
    expect(page(left()) === '3' && left().querySelector('.lg-reader') === leftReader, 'Split reloaded the left reader')
    expect(left().getBoundingClientRect().right <= right().getBoundingClientRect().left, 'Readers overlap')
    right().querySelector('.lg-reader').focus()
    await until('Right pane active', () => right().dataset.active === 'true')
    key('ArrowRight', {}, document.activeElement)
    await until('Only right reader turns', () => page(right()) === '5')
    expect(page(left()) === '3', 'Right-pane shortcut turned the left document')
    const leftText = await until('Left page text', () => left().querySelector('.lg-page[data-page="3"] .lg-text-layer span'))
    const rightText = await until('Right page text', () => right().querySelector('.lg-page[data-page="5"] .lg-text-layer span'))
    try {
      window.getSelection().setBaseAndExtent(leftText, 0, rightText, 1)
      await until('Both local selection endpoints stay mounted', () =>
        left().querySelector('.lg-page[data-page="3"][data-pin="selection"]') &&
        right().querySelector('.lg-page[data-page="5"][data-pin="selection"]'))
      expect(left().querySelectorAll('[data-pin="selection"]').length === 1 &&
        right().querySelectorAll('[data-pin="selection"]').length === 1, 'Cross-pane selection pinned unrelated pages')
    } finally {
      window.getSelection().removeAllRanges()
    }
    key('f', { ctrlKey: true }, document.activeElement)
    const search = await until('Right search', () => right().querySelector('.lg-docsearch'))
    expect(!left().querySelector('.lg-docsearch') &&
      search.getBoundingClientRect().left >= right().getBoundingClientRect().left, 'Search escaped its pane')
    key('Escape', {}, document.activeElement)
    await until('Search closes', () => !right().querySelector('.lg-docsearch'))
    right().querySelector('.lg-reader').focus()
    key('o', { ctrlKey: true }, document.activeElement)
    await until('Ctrl+O opens the right-side catalog', () => $('[role="dialog"][aria-label="选择右侧文档"]'))
    click(await until('Replace current pane from catalog', () => $('[role="dialog"] [data-document-id="3"]')))
    await until('Right document replaced', () => page(right()) === '1')
    expect(page(left()) === '3', 'Replacing the right document affected the left')
    right().querySelector('.lg-reader').focus()
    key('k', { ctrlKey: true }, document.activeElement)
    enter(await until('Global search from right', globals), 'DEEPANCHOR')
    click(await until('Result in the left document', () => $('.lg-search-results [data-document-id="1"] button')))
    await toPage(900)
    await until('Search destinations get focus', () =>
      left().contains(document.activeElement) && left().dataset.active === 'true')
    expect(page(right()) === '1', 'Opening a result in the left document changed the right document')
    const currentLeftReader = left().querySelector('.lg-reader')
    click(right().querySelector('.lg-reader-back'))
    await until('Return to one document', () => !right() && left().querySelector('.lg-reader') === currentLeftReader)
  })

  await test('split-search-follows-narrow-layout', async d => {
    const viewport = new EventTarget()
    const matchMedia = window.matchMedia
    const setNarrow = (matches) => {
      viewport.matches = matches
      viewport.dispatchEvent(new Event('change'))
    }
    window.matchMedia = query => query === '(max-width: 700px)' ? viewport : matchMedia.call(window, query)
    setNarrow(true)

    const readStarted = Promise.withResolvers()
    const releaseText = Promise.withResolvers()
    const openDocument = pdfEngine.openDocument
    pdfEngine.openDocument = async source => {
      const doc = await openDocument(source)
      const getPage = doc.getPage.bind(doc)
      doc.getPage = async n => {
        const page = await getPage(n)
        if (n !== 12) return page
        const getText = page.getTextContent.bind(page)
        page.getTextContent = async () => {
          readStarted.resolve()
          await releaseText.promise
          return getText()
        }
        return page
      }
      return doc
    }
    d.cleanup.push(() => {
      window.matchMedia = matchMedia
      pdfEngine.openDocument = openDocument
      releaseText.resolve()
    })

    launch(d, 2)
    await toPage(4)
    const panel = () => $('.lg-reader-pane[aria-label="左侧文档"] .lg-docsearch')
    const compact = () => panel()?.classList.contains('is-compact')
    const highlight = () => {
      const el = $('.lg-reader-pane[aria-label="左侧文档"] [data-active-hit]')
      return visible(el) && el
    }
    key('f', { ctrlKey: true })
    const input = await until('Single-pane search input', () => panel()?.querySelector('input'))
    enter(input, 'END0012')
    let reading = false
    void readStarted.promise.then(() => { reading = true })
    await until('Search waiting for the first hit', () => reading && panel()?.textContent.includes('搜索中'))
    click('.lg-reader-menu-btn')
    click(await until('Split reading menu', () => button('.lg-reader-menu', '左右并排阅读')))
    click(await until('Pick right book', () => $('[role="dialog"] [data-document-id="3"]')))
    await until('Split while searching', () => $('.lg-reader-workspace.is-split') &&
      panel()?.textContent.includes('搜索中'))
    expect(!compact() && !highlight(), 'Search showed a hit before its text was released')
    releaseText.resolve()
    await until('First hit revealed after switching to split', () => compact() && highlight())

    setNarrow(false)
    click(panel().querySelector('[aria-label="展开搜索结果"]'))
    await until('Expanded wide search keeps its selected result', () => !compact() &&
      panel()?.querySelector('[data-page-no="12"][aria-current="true"]'))
    setNarrow(true)
    await until('Selected hit stays visible after narrowing', () => compact() && highlight())
    expect(panel().querySelector('input') === input && input.value === 'END0012',
      'Changing layout reset the search')
  })

  await test('fullscreen-completion-after-exit', async d => {
    const db = launch(d, 1)
    const pending = Promise.withResolvers()
    const calls = []
    d.cleanup.push(pending.resolve)
    db.replies['plugin:window|set_fullscreen'] = ({ value }) => {
      calls.push(value)
      if (calls.length === 1) return pending.promise
    }
    await toPage(3)
    key('F11')
    await until('Fullscreen request in flight', () => calls[0] === true)
    key('Escape')
    await until('Exit before fullscreen reply', () => !reader() && $('.lg-shelf-title'))
    click('.lg-shelf-title')
    await toPage(3)
    pending.resolve()
    await until('Native restore runs after the late request', () => calls[1] === false)
    key('F11')
    await until('New session is able to enter fullscreen', () => calls[2] === true)
  })

  await test('catalog-paging', async d => {
    const db = launch(d)
    await until('Home', () => selectedBook() === '1')
    expect(!db.commands.some(([cmd]) => cmd === 'document_list'), 'Startup fetched whole library')
    navigate('文献库')
    await until('Directory', () => $('[data-folder-row]'))
    const docs = () => all('.lg-doc-list button')
    await until('First 100', () => docs().length === 100)
    expect($('.lg-doc-title').textContent === 'book-0001', 'Metadata replaced the filename')
    const list = $('.lg-doc-list')
    const fixed = ['.lg-library-toolbar', '.lg-filter', '.lg-roots', '.lg-library-list-head', '.lg-tree-head']
    const positions = () => fixed.map(selector => $(selector).getBoundingClientRect().top)
    const beforeScroll = positions()
    list.scrollTop = list.scrollHeight
    await frame()
    expect(list.scrollTop > 0 && !$('.lg-library').scrollTop && !document.scrollingElement.scrollTop,
      'Library window scrolled instead of the book list')
    expect(positions().every((top, i) => top === beforeScroll[i] && top >= 0),
      'Library controls moved while scrolling books')
    // IDs 1 and 2002 share the same relative path in different roots.
    const origins = await until('Library root labels', () => {
      const titles = [1, 2002].map(id => docs().find(el => Number(el.dataset.documentId) === id)?.title)
      return titles.every((title, i) => title?.includes('Root ' + (i + 1))) && titles
    })
    origins.forEach((title, i) => {
      const root = i + 1
      expect(title.includes('/example/' + root + '/shelf-01/book-0001.pdf'),
        'Library cannot distinguish duplicate book names across roots')
    })
    click('nav[aria-label="文献分页"] [aria-label="末页"]')
    const last = await until('Document 2001', () => docs().find(el => el.textContent.includes('book-2001')))
    expect(docs().length === 4, 'Missing final partial page')
    expect(!$('.lg-doc-list').scrollTop, 'New catalog page did not start at the top')
    click(last)
    await toPage(1)
    click('button[aria-label="下一页"]')
    await toPage(2)
    click('.lg-reader-back')
    await until('Last book progress saved', () => db.saved.get(2001)?.pageNo === 2)
    key('k', { ctrlKey: true })
    enter(await until('Global search', globals), 'COMMONMARK')
    const pages = 'nav[aria-label="检索分页"]'
    const originVisible = (id, title) => {
      const result = $('.lg-search-results > li[data-document-id="' + id + '"]')
      return result?.querySelector('strong')?.title === title && result.querySelector('button')?.title === title
    }
    await until('Search shows first root', () => originVisible(1, origins[0]))
    const results = $('.lg-search-results')
    expect(results.querySelector('mark')?.textContent === 'COMMONMARK', 'Missing library result highlight')
    const queryTop = globals().getBoundingClientRect().top
    results.scrollTop = results.scrollHeight
    await frame()
    expect(results.scrollTop > 0 && globals().getBoundingClientRect().top === queryTop,
      'Scrolling search results moved the search bar')
    click(await until('Search pagination', () => $(pages + ' [aria-label="末页"]')))
    await until('Search final page', () => $('.lg-search-results')?.textContent.includes('book-0003'))
    await until('Search shows second root', () => originVisible(2002, origins[1]))
    db.state.snapshot = 'snapshot-2'
    click(pages + ' [aria-label="上一页"]')
    await until('Restart changed snapshot', () => $('.lg-search-results strong')?.textContent === 'book-0001')
    expect($('.lg-query-status').textContent.includes('已更新'), 'Missing snapshot change notice')
    return { lastSavedPage: db.saved.get(2001).pageNo, distinctOrigins: new Set(origins).size }
  })

  await test('directory-return', async d => {
    const db = launch(d, undefined, 19)
    await until('Home before folder selection', () => selectedBook() === '1')
    navigate('文献库')
    await selectLastShelf()
    key('ArrowLeft', {}, folderNamed('Root 2'))
    await until('Fold other root', () => folderNamed('Root 2').ariaExpanded === 'false')
    const restore = async reason => {
      const mark = db.commands.length
      navigate('文献库')
      await until('Reload folder page after ' + reason, () => $('.lg-tree nav span') && firstBook() === '1996')
      const offsets = db.commands.slice(mark)
        .filter(([name, a]) => name === 'library_directory' && a.query.rootId === 1)
        .map(([, a]) => a.query.offset)
      const state = d.stats[reason] = {
        folder: activeFolder()?.title ?? null, page: $('.lg-tree nav span').textContent, offsets,
      }
      expect(state.folder === 'shelf-106' && state.page === '3 / 3',
        'Lost active folder on return from ' + reason)
      expect(offsets.length && offsets.every(n => n === 100), 'Walked other directory pages on return')
      expect(folderNamed('Root 2').ariaExpanded === 'false', 'Reopened a collapsed sibling')
    }
    navigate('设置')
    await until('Settings', () => $('.lg-settings'))
    await restore('settings')
    click('.lg-doc-list button')
    await toPage(1)
    click('.lg-reader-back')
    await until('Home after opening scoped book', () => !reader() && $('.lg-nav'))
    await restore('reader')
    key('ArrowRight', {}, folderNamed('Root 2'))
    click(await until('Select second root shelf', () => folderNamed('shelf-01')))
    await until('Second root scope', () => firstBook() === '2002')
    for (const page of [2, 1]) {
      click('.lg-tree nav [aria-label="上一页"]')
      await until('Return first root to page ' + page, () => $('.lg-tree nav span').textContent === page + ' / 3')
    }
    const twins = all('[data-folder-row][title="shelf-01"]')
    expect(twins.length === 2 && activeFolder() === twins[1] && firstBook() === '2002',
      'Paging a sibling switched to the wrong same-named folder')
    click(twins[0])
    await until('First root scope', () => firstBook() === '1')
    click('.lg-tree nav [aria-label="下一页"]')
    await until('Paged away from selected folder', () => !!folderNamed('shelf-51'))
    expect(activeFolder() === folderNamed('Root 1'), 'Kept a hidden selection after paging')
    click(folderNamed('shelf-51'))
    await until('Select visible folder', () => activeFolder()?.title === 'shelf-51')
    key('ArrowLeft', {}, folderNamed('Root 1'))
    await until('Collapse active branch', () => !folderNamed('shelf-51'))
    expect(activeFolder() === folderNamed('Root 1') && folderNamed('Root 1').ariaExpanded === 'false',
      'Collapsed branch hid or reopened the active folder')
    key('ArrowRight', {}, folderNamed('Root 1'))
    await until('Redisplay collapsed page', () => folderNamed('shelf-51'))
  })

  await test('directory-clamp-and-late-reply', async d => {
    const db = launch(d, undefined, 19)
    await until('Home before directory changes', () => selectedBook() === '1')
    navigate('文献库')
    await selectLastShelf()
    const gate = Promise.withResolvers()
    d.cleanup.push(gate.resolve)
    let holdRoots = false
    const pendingRoots = Promise.withResolvers()
    d.cleanup.push(pendingRoots.resolve)
    const offsets = d.stats.offsets = []
    db.replies.library_directory = async ({ query: { rootId, limit, offset } }) => {
      if (rootId == null) {
        if (holdRoots) {
          d.stats.rootPending = true
          await pendingRoots.promise
        }
        const items = db.roots.map(root => ({ rootId: root.id, name: root.displayName,
          path: '', docCount: root.id === 1 ? 2001 : 3, hasChildren: true }))
        return { items, total: items.length, documents: 2004, limit, offset }
      }
      expect(rootId === 1, 'Unexpected refresh of unrelated root')
      offsets.push(offset)
      // First refresh waits behind the next one. The new third page is empty.
      const total = offsets.length === 1 ? 106 : 70
      if (total === 106) await gate.promise
      const items = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => {
        const name = 'shelf-' + String(offset + i + 1).padStart(2, '0')
        return { rootId, path: name, name, docCount: 19, hasChildren: false }
      })
      return { items, total, documents: 2001, limit, offset }
    }
    const changed = () => emit('library://changed', { rootId: 1, kinds: ['updated'], documentIds: [1996] })
    await changed()
    await until('Held old page', () => offsets.length === 1)
    await changed()
    await until('Clamp directory to new last page', () => $('.lg-tree nav span')?.textContent === '2 / 2')
    gate.resolve()
    await frame()
    await frame()
    expect(offsets.join(',') === '100,100,50' && folderNamed('shelf-70') && !folderNamed('shelf-106'),
      'Out-of-range page was not clamped once or an old reply replaced the new page')
    expect(activeFolder() === folderNamed('Root 1') && firstBook() === '1',
      'Removed shelf left a hidden filter')
    click(folderNamed('shelf-51'))
    await until('Another valid folder', () => firstBook() === '951')
    holdRoots = true
    await changed()
    await until('Delayed root page', () => d.stats.rootPending)
    key('ArrowLeft', {}, folderNamed('Root 1'))
    await until('Collapse during refresh', () => !folderNamed('shelf-51'))
    expect(activeFolder() === folderNamed('Root 1'), 'Pending refresh hid the selected folder on collapse')
    pendingRoots.resolve()
    await until('Parent scope after refresh', () => firstBook() === '1')
    expect(folderNamed('Root 1').ariaExpanded === 'false', 'Late root page undid a collapse')
  })

  await test('directory-scope-and-refresh', async d => {
    const db = launch(d, undefined, 19)
    await until('Home', () => selectedBook() === '1')
    navigate('文献库')
    const docs = () => all('.lg-doc-list button')
    const folders = () => all('[data-folder-row]')
    const folder = title => folders().find(el => el.title === title)
    const next = () => $('nav[aria-label="Root 1目录分页"] [aria-label="下一页"]')
    await until('Initial directories', () => folders().length === 53 && docs().length === 100)
    expect($('.lg-tree-count').textContent === '2004', 'Wrong total in library tree')
    click(next())
    await until('Second directory page', () => folder('shelf-51') && !next().disabled)
    click(next())
    click(await until('Last shelf', () => folder('shelf-106')))
    await until('Scope by root and shelf', () => docs().length === 6 && docs()[0].dataset.documentId === '1996')
    const filter = $('.lg-filter')
    enter(filter, 'book-2001')
    await until('Narrow shelf results', () => docs().length === 1 && docs()[0].dataset.documentId === '2001')
    key('Escape', {}, filter)
    await until('Clear shelf filter', () => docs().length === 6)
    const second = folder('Root 2')
    key('ArrowLeft', {}, second)
    await until('Fold second root', () => second.getAttribute('aria-expanded') === 'false' && folders().length === 8)
    key('ArrowRight', {}, second)
    await until('Unfold second root', () => folder('shelf-01'))
    click(folder('shelf-01'))
    await until('Second root has three books', () => docs().length === 3 && docs()[0].dataset.documentId === '2002')
    const mark = db.commands.length
    for (let i = 0; i < 30; ++i) {
      await emit('library://changed', { rootId: 1, kinds: ['updated'], documentIds: [i + 1] })
    }
    const changed = cmd => db.commands.slice(mark).filter(([name]) => name === cmd)
    await until('Changed first root reloaded', () => changed('library_directory').some(([, a]) => a.query.rootId === 1))
    await frame()
    const requests = changed('library_directory')
    expect(requests.length === 2 && !requests.some(([, a]) => a.query.rootId === 2), 'Refetched unrelated directory')
    expect(!changed('document_list').length && docs().length === 3, 'Refetched unrelated books')
    for (let i = 1; i <= 20; ++i) {
      await emit('index://job-finished', { documentId: 2002, jobId: i, state: 'done', error: null })
    }
    await until('Selected book refreshed', () => changed('document_list').length)
    await frame()
    expect(changed('document_list').length === 1, 'Duplicate visible page refresh')
    for (const [name, args] of db.commands) {
      if (name === 'library_directory') expect(args.query.limit === 50, 'Unbounded directories')
      if (name === 'document_list') expect(args.query.limit === 100, 'Unbounded book query')
    }
    return { directoryRefreshes: requests.length, documentRefreshes: changed('document_list').length }
  })

  await test('global-keyboard-and-focus', async d => {
    const db = launch(d)
    await until('Home', () => selectedBook() === '1')
    navigate('文献库')
    const book = await until('Focus origin', () => $('.lg-doc-list button'))
    book.focus()
    key('k', { ctrlKey: true }, book)
    const input = await until('Focused overlay input', () => globals() === document.activeElement && globals())
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'COMMONMARK')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    key('Enter', { isComposing: true }, input)
    await frame()
    expect(!db.commands.some(([cmd]) => cmd === 'search_global'), 'IME submitted global search')
    key('Enter', {}, input)
    await until('20 groups of three', () => all('.lg-search-results > li').length === 20
      && all('.lg-search-results button').length === 60)
    const last = all('.lg-search-results button').at(-1)
    key('Tab', { shiftKey: true }, input)
    expect(document.activeElement === last, 'Focus escaped overlay at first control')
    key('Tab', {}, last)
    expect(document.activeElement === input, 'Focus escaped overlay at last control')
    enter(input, 'STALE')
    await until('Pending new request', () => db.commands.filter(([cmd]) => cmd === 'search_global').length === 2)
    key('Escape', {}, input)
    await until('Focus restored', () => !globals() && document.activeElement === book)
    db.stale.resolve()
    await frame()
    key('k', { ctrlKey: true }, book)
    await until('Reopened search', globals)
    expect(!globalResult(), 'Closed request published stale results')
    for (const [, args] of db.commands.filter(([cmd]) => cmd === 'search_global')) {
      expect(args.params.documentLimit === 20 && args.params.hitsPerDocument === 3, 'Global search limit mismatch')
    }
  })

  await test('index-standby-takeover', async d => {
    const db = launch(d)
    const status = () => $('.lg-status')?.textContent ?? ''
    const requests = name => db.commands.filter(([cmd]) => cmd === name).length
    const other = () => button('.lg-library-toolbar', '其他窗口管理索引')
    const pause = () => button('.lg-library-toolbar', '暂停索引')
    const resume = () => button('.lg-library-toolbar', '恢复索引')
    Object.assign(db.index, { workerOwner: 'external', current: null })
    await until('Remote owner in header', () => status().includes('其他窗口') && selectedBook() === '1')
    const old = Promise.withResolvers()
    const late = Promise.withResolvers()
    d.cleanup.push(() => { old.resolve({ ...db.index }); late.resolve() })
    const initial = requests('index_status')
    db.replies.index_status = () => old.promise
    navigate('文献库')
    await until('Library waiting for status', () => requests('index_status') > initial && firstBook())
    const before = requests('document_list')
    Object.assign(db.index, { documentsIndexed: 1930, documentsPending: 74, queued: 73 })
    await emit('index://progress', { ...db.index })
    await until('Changed remote counts', () => other()?.disabled && status().includes('1930/2004'))
    other().click()
    old.resolve({ ...db.index, workerOwner: 'local', manualPaused: true, paused: true })
    delete db.replies.index_status
    await until('External completion refreshed visible books', () => requests('document_list') > before)
    expect(other()?.disabled && !resume() && !requests('index_pause'), 'Stale snapshot enabled manual control')
    expect(requests('document_list') === before + 1, 'Repeated remote refresh')

    const owner = async workerOwner => {
      db.index.workerOwner = workerOwner
      await emit('index://progress', { ...db.index })
    }
    await owner('local')
    db.replies.index_pause = () => late.promise
    click(await until('Local takeover', () => pause() && !pause().disabled && pause()))
    await until('Outstanding local request', () => requests('index_pause') === 1)
    await owner('external')
    await until('Ownership lost', () => other()?.disabled)
    late.resolve()
    delete db.replies.index_pause
    await frame()
    await frame()
    expect(other()?.disabled && !resume(), 'Late acknowledgment replaced the remote status')
    await owner('local')
    click(await until('Control after takeover', () => pause() && !pause().disabled && pause()))
    await until('Owner can pause again', () => db.index.manualPaused && resume())
    expect(requests('index_pause') === 2, 'Unexpected manual request from standby')
  })

  await test('index-pause-ownership', async d => {
    const db = launch(d)
    await until('Index progress', () => $('.lg-status')?.textContent.includes('1929/2004'))
    navigate('文献库')
    const pause = () => button('.lg-library-toolbar', '暂停索引')
    const resume = () => button('.lg-library-toolbar', '恢复索引')
    click(await until('Manual pause', () => pause() && !pause().disabled && pause()))
    await until('Manual pause acknowledged', () => db.index.manualPaused && resume())
    await emit('index://progress', { ...db.index })
    await until('Paused indicator', () => $('.lg-status')?.textContent.includes('已暂停'))
    click(await until('Read while manually paused', () => $('.lg-doc-list [data-document-id="1"]')))
    await toPage(3)
    for (let i = 0; i < 30; ++i) {
      reader().dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 2 }))
      await frame()
    }
    await until('Reader pause', () => db.state.readerPaused)
    click('.lg-reader-back')
    await until('Reader released pause', () => !db.state.readerPaused && !reader())
    expect(db.index.manualPaused && db.index.paused, 'Reader released manual pause')
    navigate('文献库')
    click(await until('Resume manually', () => resume() && !resume().disabled && resume()))
    await until('Resumed', () => !db.index.paused && !!pause())
    expect(db.pauses.map(p => p.source + Number(p.paused)).join() === 'manual1,reader1,reader0,manual0',
      'Unbalanced pause/resume IPC')
    return { pauseRequests: db.pauses.length }
  })
}
