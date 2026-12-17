import { fixture, progress } from './driver.jsx'
import { $, all, click, enter, expect, frame, key, until } from './dom.mjs'

const idleKey = 'perf.idleTextPrefetchPages'
const readCount = d => d.commands.filter(name => name === 'settings_get_all').length
const perfButtons = async () => {
  click('.lg-reader-menu-btn')
  click(await until('Performance menu', () => $('.lg-reader-performance summary')))
  return all('.lg-reader-performance button')
}

export async function preferences(test) {
  await test('single-settings-read', async d => {
    const reads = d.stats.reads = []
    const saves = d.stats.saves = []
    // Keep one ThemeProvider alive across four real reader sessions. Its
    // startup read is independent of the per-document settings read.
    for (const [i, n] of [6, 1, 10, 14].entries()) {
      const source = fixture()
      source.doc.docId = i + 7
      source.release()
      const before = readCount(d)
      d.mount({ doc: source.doc, documentId: i + 7, initialPage: i === 3 ? n : undefined,
        progress: i === 1 ? null : { ...progress('single', n, 1.25), documentId: i + 7 },
        settings: { 'reader.defaultMode': 'single', 'reader.defaultScale': '1.25', [idleKey]: '2',
          'perf.preloadDocumentMax': '3' }, ipc: { settings_set: p => saves.push(p) } })
      await d.waitForVisibleCanvas(n)
      await until('Idle text prefetch for ' + n, () => source.texts.includes(n + 1) && source.texts.includes(n + 2))
      expect(!source.rendered.some(page => page !== n), 'Idle text prefetch triggered offscreen drawing')
      expect(!source.texts.includes(n + 3), 'Prefetched beyond configured pages')
      expect(d.api.scale === 1.25 && d.api.mode === 'single', 'Shared preferences changed reader defaults')
      reads.push(readCount(d) - before)
    }
    const [idle, preload] = await perfButtons()
    const label = () => idle.querySelector('kbd').textContent
    expect(label() === '+2 页' && preload.disabled && preload.textContent.includes('未启用'), 'Invalid performance settings')
    click(idle)
    await until('Prefetch four pages', () => label() === '+4 页')
    click(idle)
    await until('Disable prefetch', () => label() === '关闭')
    expect(saves.length === 2 && saves.every(p => p.key === idleKey) && saves.map(p => p.value).join() === '4,0',
      'Unexpected preference writes')
    expect(reads.join() === '2,1,1,1', 'Extra settings IPC requests ' + reads)
  })
  await test('late-prefetch-preference', async d => {
    const settings = Promise.withResolvers()
    const old = { [idleKey]: '4' }
    d.cleanup.push(() => settings.resolve(old))
    const source = fixture()
    source.release()
    d.mount({ doc: source.doc, progress: progress('single', 25), settings: settings.promise })
    await d.waitForVisibleCanvas(25)
    const [idle] = await perfButtons()
    expect(idle.textContent.includes('关闭'), 'Prefetch enabled before preferences arrived')
    click(idle)
    await until('User enabled two-page prefetch', () => source.texts.includes(27))
    settings.resolve(old)
    await frame()
    await frame()
    await frame()
    d.stats.reads = readCount(d)
    d.stats.pages = source.texts.slice()
    expect(idle.textContent.includes('+2 页') && !source.texts.includes(28), 'Late settings replaced user edits')
    expect(d.stats.reads === 2, 'Expected one theme read and one reader settings read')
  })
  await test('bookmark-edit-and-clear', async d => {
    const source = fixture()
    d.cleanup.push(source.release)
    const notes = d.stats.notes = []
    const mark = { documentId: 7, pageNo: 900, title: 'Title', note: 'Old note', id: 1 }
    d.mount({ doc: source.doc, progress: progress('single'), ipc: {
      bookmark_list: () => [{ ...mark }],
      bookmark_update: args => {
        expect(args.id === mark.id, 'Edited the wrong bookmark')
        notes.push(args.note)
        if (args.note != null) mark.note = args.note
      },
    } })
    await d.waitForVisibleCanvas(900)
    key('b')
    for (const value of ['Revision', '']) {
      click(await until('Bookmark edit', () => $('.lg-bookmark button[title="编辑标题与备注"]')))
      const input = await until('Note input', () => $('.lg-bookmark-input[placeholder^="备注"]'))
      expect(input.value === mark.note, 'Stale note on edit')
      enter(input, '  ' + value + '  ')
      await until('Editor closed', () => $('.lg-bookmark-go') && !$('.lg-bookmark-input'))
      await frame()
      expect(mark.note === value && ($('.lg-bookmark-note')?.textContent ?? '') === value, 'Note was not saved or cleared')
    }
    expect(notes.length === 2 && notes[1] === '', 'Blank note must be an explicit update')
  })
}
