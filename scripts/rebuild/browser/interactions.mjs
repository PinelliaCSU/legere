// Independent sessions, with actual AppShell navigation for history and
// index yielding. Never persist synthetic progress outside this test process.
import { launch } from './app.jsx'
import { fixture, progress } from './driver.jsx'
import { $, all, click, currentPage, elapsed, enter, expect, frame, jump, key, reader, until, visibleCanvases } from './dom.mjs'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const shown = n => currentPage() === n && visibleCanvases(n).length > 0
const toPage = n => until('Visible app page ' + n, () => shown(n))
const history = async () => {
  click('[aria-label="阅读历史"]')
  click(await until('Other book in history', () => $('.lg-history-panel li button')))
}

async function historyRace(test, explicit) {
  await test(explicit ? 'pending-progress-explicit' : 'pending-progress-history', async d => {
    const db = launch(d, 1)
    db.saved.set(1, { ...db.saved.get(1), pageNo: 2, mode: 'single' })
    const writes = d.stats.writes = []
    const applied = d.stats.applied = []
    const delayedSave = Promise.withResolvers()
    d.cleanup.push(delayedSave.resolve)
    let started
    let settled = false
    db.replies.progress_save = async ({ progress: p }) => {
      const id = p.documentId
      if (id === 1) writes.push(p.pageNo)
      if (id === 1 && p.pageNo === 95 && started === undefined) {
        started = performance.now()
        await delayedSave.promise
        settled = true
        d.stats.delayedMs = elapsed(started)
      }
      // Match the persistent store's rejection of out-of-order timestamps.
      if (p.updatedAt > db.saved.get(id).updatedAt) {
        db.saved.set(id, { ...p })
        if (id === 1) applied.push(p.pageNo)
      }
    }
    await toPage(2)
    await jump(95)
    await toPage(95)
    await history()
    await toPage(4)
    const previous = reader()
    expect(started !== undefined && !settled && db.saved.get(1).pageNo === 2,
      'Slow page 95 save was not outstanding while reading the second book')
    if (explicit) {
      key('k', { ctrlKey: true })
      enter(await until('Global query', () => $('.lg-overlay input')), 'DEEPANCHOR')
      click(await until('Explicit result', () => $('.lg-search-results [data-document-id="1"] button')))
    } else {
      await history()
    }
    const first = await until('First page after switching back', () =>
      !previous.isConnected && reader() && shown(currentPage()) && currentPage())
    d.stats.first = first
    d.stats.returnMs = elapsed(started)
    d.stats.stillPending = !settled
    delayedSave.resolve()
    await until('Original progress write returned', () => settled)
    await frame()
    await frame()
    d.stats.after = currentPage()
    click('.lg-reader-back')
    await until('Leave reader after reopening', () => !reader() && $('.lg-shelf-title'))
    await frame()
    d.stats.final = db.saved.get(1).pageNo
    const expected = explicit ? 900 : 95
    expect(d.stats.stillPending, 'Reopening waited for the old write')
    expect(first === expected && d.stats.after === expected, 'Reopened stale page or applied late progress')
    expect(!writes.slice(writes.indexOf(95)).includes(2) && d.stats.final === expected, 'Stale page replaced newer progress')
  })
}

async function guardedProgress(test) {
  await test('failed-progress-page-up', async d => {
    d.mount({ pdf: 'reader/short-12.pdf', ipc: {
      progress_get: async () => { throw { code: 'E_INTERNAL' } },
    } })
    await d.waitForVisibleCanvas(1)
    const warning = () => $('[data-progress-error="read"]')
    const flush = () => window.dispatchEvent(new PageTransitionEvent('pagehide'))
    expect(warning(), 'Initial progress failure not shown')
    key('PageUp')
    await frame()
    await frame()
    flush()
    d.stats.invalid = { page: currentPage(), warning: !!warning(), writes: d.stats.progress.slice() }
    key('PageDown')
    await d.waitForVisibleCanvas(2)
    flush()
    expect(d.stats.invalid.page === 1 && d.stats.invalid.warning && !d.stats.invalid.writes.length,
      'PageUp on the first page cleared progress protection')
    expect(!warning() && d.stats.progress.join() === '2', 'Real page change did not resume progress saving')
  })
}

function type(input, value, composing = false) {
  input.focus()
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
  input.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, isComposing: composing }))
}
const titleInput = () => $('.lg-bookmark-input[placeholder="标题"]')
const noteInput = () => $('.lg-bookmark-input[placeholder^="备注"]')
const edit = async i => {
  const row = () => all('.lg-bookmark')[i]
  click(await until('Bookmark to edit', () => row()?.querySelector('button[title="编辑标题与备注"]')))
  await until('Editor on row ' + i, () => row().querySelector('.lg-bookmark-input'))
}
async function bookmarks(d, blocking) {
  const source = fixture()
  d.cleanup.push(source.release)
  const marks = [1, 2].map(id => ({ documentId: 7, id, pageNo: 899 + id, title: 'Item ' + id, note: 'Note ' + id }))
  const updates = d.stats.updates = []
  d.mount({ doc: source.doc, progress: progress('single'), ipc: {
    bookmark_list: () => marks.map(mark => ({ ...mark })),
    bookmark_update: async args => {
      updates.push(args.id)
      if (blocking && args.id === 1) await blocking
      Object.assign(marks[args.id - 1], args)
    },
  } })
  await d.waitForVisibleCanvas(900)
  key('b')
  await edit(0)
  return marks
}
async function bookmarkCases(test) {
  for (const field of ['title', 'note']) {
    await test('bookmark-ime-' + field, async d => {
      const marks = await bookmarks(d)
      const input = field === 'title' ? titleInput() : noteInput()
      input.focus()
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      type(input, '书签修改', true)
      key('Enter', { isComposing: true }, input)
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '书签修改' }))
      await frame()
      await frame()
      d.stats.early = d.stats.updates.length
      expect(!d.stats.early && input.isConnected && input.value === '书签修改', 'IME confirmation saved the bookmark')
      key('Enter', {}, input)
      await until('Normal Enter saved bookmark', () => !input.isConnected && marks[0][field] === '书签修改')
      expect(d.stats.updates.join() === '1', 'Bookmark was saved more than once')
    })
  }
  await test('bookmark-late-save', async d => {
    const gate = Promise.withResolvers()
    d.cleanup.push(gate.resolve)
    const marks = await bookmarks(d, gate.promise)
    enter(titleInput(), 'First revision')
    await until('First save in flight', () => d.stats.updates.length)
    await edit(1)
    type(titleInput(), 'Second revision')
    type(noteInput(), 'New note')
    await frame()
    gate.resolve()
    await until('First row refreshed', () => $('.lg-bookmark-title')?.textContent.includes('First revision'))
    await frame()
    d.stats.draftVisible = !!titleInput()
    expect(titleInput()?.value === 'Second revision' && noteInput()?.value === 'New note', 'Slow reply discarded the next draft')
    key('Enter', {}, noteInput())
    await until('Second save committed', () => !titleInput() && marks[1].title === 'Second revision')
    expect(d.stats.updates.join() === '1,2' && marks[1].note === 'New note', 'Wrong bookmark updated after late reply')
  })
}

// HTMLElement.click() has no pointer coordinates and detail = 0. Send the
// mouse sequence to the actual control without any wheel or keyboard shortcut.
function mouseClick(target) {
  const el = typeof target === 'string' ? $(target) : target
  expect(el?.isConnected && !el.disabled, 'Mouse control missing or disabled')
  const rect = el.getBoundingClientRect()
  const point = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
    bubbles: true, cancelable: true, detail: 1, pointerType: 'mouse', pointerId: 1, isPrimary: true }
  const down = { ...point, buttons: 1 }
  el.dispatchEvent(new PointerEvent('pointerdown', down))
  if (el.dispatchEvent(new MouseEvent('mousedown', down))) el.focus()
  el.dispatchEvent(new PointerEvent('pointerup', point))
  el.dispatchEvent(new MouseEvent('mouseup', point))
  el.dispatchEvent(new PointerEvent('click', point))
}

async function mouseCases(test) {
  for (const action of ['next', 'zoom', 'outline']) {
    await test('mouse-index-' + action, async d => {
      const db = launch(d, 1)
      db.saved.set(1, { ...db.saved.get(1), mode: 'single', pageNo: 900 })
      await toPage(900)
      // Pause delay is 150 ms. Automatic resume must not count as input.
      await delay(220)
      d.stats.before = db.pauses.length
      expect(!db.pauses.length, 'Automatic resume sent a reader pause')
      if (action === 'next') {
        for (let page = 901; page <= 906; ++page) {
          mouseClick('.lg-reader-dock [aria-label="下一页"]')
          await until('Next page ' + page, () => currentPage() === page)
          await delay(35)
        }
        await toPage(906)
      } else {
        mouseClick('.lg-reader-menu-btn')
        if (action === 'zoom') {
          const plus = await until('Zoom control', () => $('.lg-reader-menu-step[title^="放大"]'))
          await delay(220)
          expect(!db.pauses.length, 'Opening the zoom menu counted as a zoom')
          for (let i = 0; i < 5; ++i) {
            mouseClick(plus)
            await delay(45)
          }
          expect($('.lg-reader-menu-value').textContent.includes('200%'), 'Mouse zoom did not change scale')
        } else {
          mouseClick(await until('Outline item', () => all('.lg-reader-menu-item').find(el => el.textContent.includes('目录'))))
          const link = await until('Outline link', () => all('.lg-outline li button').find(el => el.textContent.includes('Jump 901')))
          await delay(220)
          expect(!db.pauses.length, 'Opening the outline counted as a jump')
          mouseClick(link)
          await toPage(901)
        }
      }
      await delay(220)
      d.stats.page = currentPage()
      d.stats.paused = db.state.readerPaused
      expect(d.stats.paused && db.pauses.length === 1 && db.pauses[0].source === 'reader',
        'Mouse ' + action + ' did not pause indexing exactly once')
      click('.lg-reader-back')
      await until('Reader pause released on exit', () => !reader() && !db.state.readerPaused)
      d.stats.calls = db.pauses.map(p => p.source + Number(p.paused))
      expect(d.stats.calls.join() === 'reader1,reader0', 'Unbalanced reader pause on exit')
    })
  }
}

export async function interactionCases(test) {
  await historyRace(test, false)
  await historyRace(test, true)
  await guardedProgress(test)
  await bookmarkCases(test)
  await mouseCases(test)
}
