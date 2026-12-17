import { fixture, progress } from './driver.jsx'
import { $, all, click, currentPage, expect, frame, jump, key, reader, search, slot, slots, text, until, visible } from './dom.mjs'

const active = () => $('.lg-page [data-active-hit]')
function gated(driver) {
  const input = fixture()
  driver.cleanup.push(input.release)
  return input
}

export async function zoomTarget(d) {
  const { doc, release } = gated(d)
  release()
  // At minimum scale the last page cannot reach the top. The page in the
  // centre is not the explicit destination, which must stay selected.
  d.mount({ doc, progress: progress('continuous', 1200, 0.25), observe: true })
  await d.waitForExact(1200, 0.25)
  const host = reader()
  const centre = () => host.getBoundingClientRect().top + host.clientHeight / 2
  expect(slot(1200).getBoundingClientRect().top > centre(), 'Missing end-of-book clamp')
  d.api.goToPage(900)
  await d.waitForExact(900, 0.25)
  await until('Visible measured zoom anchor', () => visible(text(902, 'PAGE902')))
  const anchor = slot(902).getBoundingClientRect()
  const clientX = Math.round(anchor.left + anchor.width / 2)
  const clientY = Math.round(anchor.top + anchor.height / 2)
  expect(clientY < host.getBoundingClientRect().top + host.clientHeight && currentPage() === 900,
    'Jump lost the explicit page before zoom')
  for (let i = 0; i < 8; i++) {
    const accepted = host.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100, clientX, clientY,
    }))
    expect(!accepted, 'Reader did not consume Ctrl+wheel')
    await frame()
  }
  await until('Cross-page zoom', () => d.api.scale > 1.4 && !visible(slot(900)))
  const target = slot(902).getBoundingClientRect()
  expect(target.top < centre() && target.bottom > centre(), 'Zoom did not place page 902 at the centre')
  d.stats.zoomTarget = { page: currentPage(), scale: d.api.scale }
  expect(currentPage() === 902 && d.api.currentPage === 902, 'Offscreen jump target stayed active after zoom')
  await d.waitForExact(902, d.api.scale)
  window.dispatchEvent(new PageTransitionEvent('pagehide'))
  await until('Progress follows the zoomed page', () => d.stats.progress.at(-1) === 902)
  key('ArrowRight')
  await d.waitForVisibleCanvas(903)
}

export async function navigation(test) {
  await test('jump-input-ime-and-focus', async d => {
    const { doc } = gated(d)
    let exits = 0
    d.mount({ doc, progress: progress('single', 900, 1), onExit: () => { exits++ } })
    await d.waitForVisibleCanvas(900)
    const capsule = $('.lg-page-capsule')
    const options = $('.lg-reader-menu-btn')
    const open = async trigger => {
      trigger.focus()
      click(trigger)
      const input = await until('Page input', () => $('.lg-reader-menu-input'))
      if (trigger === capsule) await until('Page input focused', () => document.activeElement === input)
      else input.focus()
      return input
    }
    const type = (input, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    let input = await open(capsule)
    type(input, '42')
    for (const event of [{ isComposing: true }, { keyCode: 229 }]) {
      for (const name of ['Enter', 'Escape']) {
        expect(key(name, event, input), 'Page input intercepted native IME confirmation')
        await frame()
        expect(currentPage() === 900 && input.isConnected && input === document.activeElement && !exits,
          'Composing ' + name + ' jumped, dismissed the input or exited the reader')
      }
    }
    key('Enter', {}, input)
    await d.waitForVisibleCanvas(42)
    expect(!input.isConnected && document.activeElement === capsule, 'Enter lost page trigger focus')
    key('f', { ctrlKey: true }, capsule)
    await until('Search behind page menu', () => $('.lg-docsearch input'))
    input = await open(capsule)
    key('Escape', {}, input)
    await until('Dismiss only the jump menu', () => !input.isConnected)
    expect(document.activeElement === capsule && $('.lg-docsearch input') && !exits,
      'Escape lost focus or closed the underlying search')
    key('Escape', {}, capsule)
    await until('Close search', () => !$('.lg-docsearch'))
    input = await open(options)
    type(input, '73')
    const submit = $('.lg-reader-menu-fit[title="跳到输入的页码"]')
    submit.focus()
    click(submit)
    await d.waitForVisibleCanvas(73)
    expect(!input.isConnected && document.activeElement === options && !exits,
      'Button jump did not return focus to the options trigger')
    return { composingKeys: 4, exits, page: currentPage() }
  })

  await test('unmeasured-jump-origin', async d => {
    const landings = d.stats.landings = []
    for (const mode of ['single', 'continuous']) {
      d.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress(mode, 1, 1), observe: true })
      await until('Open mixed book in ' + mode, () => d.api?.mode === mode && d.api.pageCount === 1200)
      await d.waitForExact(1, 1)
      // The first page is 595 x 842. The third is taller, and 901 is
      // 1440 x 720. Neither is measured before the single-page jumps.
      for (const page of mode === 'single' ? [3, 901] : [901]) {
        for (const visit of ['first', 'repeat']) {
          await jump(page)
          await d.waitForExact(page, 1)
          const host = reader()
          const top = slot(page).getBoundingClientRect().top - host.getBoundingClientRect().top
          landings.push({ mode, page, visit, left: host.scrollLeft,
            topError: mode === 'single' ? host.scrollTop : top })
          d.api.goToPage(1)
          await d.waitForExact(1, 1)
        }
      }
    }

    // A real scroll during a delayed measurement supersedes the jump.
    const gate = Promise.withResolvers()
    d.cleanup.push(gate.resolve)
    const { doc } = gated(d)
    const getPage = doc.getPage.bind(doc)
    doc.getPage = async n => {
      if (n === 901) await gate.promise
      return getPage(n)
    }
    d.mount({ doc, progress: progress('single', 6, 1), observe: true })
    await d.waitForExact(6, 1)
    d.api.goToPage(901)
    await until('Estimated destination', () => currentPage() === 901 && slot(901))
    const host = reader()
    const anchorY = host.clientHeight / 2
    const centre = () => {
      const page = slot(901).getBoundingClientRect()
      return (host.getBoundingClientRect().top + anchorY - page.top) / page.height
    }
    host.scrollTop = 90
    await frame()
    await frame()
    const before = centre()
    gate.resolve()
    await d.waitForExact(901, 1)
    d.stats.scrollError = Math.abs(centre() - before) * 720
    expect(host.scrollTop > 0 && d.stats.scrollError <= 1, 'Measurement undid a user scroll')
    expect(landings.every(item => Math.abs(item.left) <= 1 && Math.abs(item.topError) <= 1),
      'An explicit jump moved away from the top-left after first measurement')
    await zoomTarget(d)
  })

  await test('text-layer-recovery', async d => {
    const { doc, release } = gated(d)
    release()
    const getPage = doc.getPage.bind(doc)
    const attempts = d.stats.textAttempts = { 900: 0, 901: 0, 902: 0 }
    let persistent = true
    doc.getPage = async n => {
      const page = await getPage(n)
      if (!(n in attempts)) return page
      const extract = page.getTextContent.bind(page)
      page.getTextContent = async () => {
        attempts[n]++
        if (attempts[n] === 1 || (n === 901 && persistent)) throw Error('Extraction unavailable')
        return extract()
      }
      return page
    }
    d.mount({ doc, progress: progress('single', 900, 1), observe: true })
    await d.waitForExact(900, 1)
    expect(attempts[900] === 1 && !text(900, 'DEEPANCHOR'), 'Missing initial text failure')
    const zoom = async (n, scale) => {
      d.api.setScale(scale)
      await d.waitForExact(n, scale)
      await frame()
    }
    await zoom(900, 1.1)
    const restored = text(900, 'DEEPANCHOR')
    expect(restored && attempts[900] === 2, 'Zoom failed to recover selectable text')
    const selection = getSelection()
    selection.setBaseAndExtent(restored.firstChild, 0, restored.firstChild, restored.firstChild.length)
    await zoom(900, 1.2)
    expect(selection.anchorNode === restored.firstChild && selection.toString() === 'DEEPANCHOR'
      && attempts[900] === 2, 'Rebuilt a working selection during zoom')
    selection.removeAllRanges()
    d.api.goToPage(901)
    await d.waitForExact(901, 1.2)
    for (const scale of [1.1, 1.2, 1.3, 1]) await zoom(901, scale)
    d.stats.readsAfterFourZooms = attempts[901]
    expect(attempts[901] === 2 && !slot(901).querySelector('.lg-page-placeholder, .lg-text-layer'),
      'A persistent text failure caused repeated work or obscured the rendered page')
    persistent = false
    d.api.goToPage(902)
    await d.waitForExact(902, 1)
    expect(attempts[902] === 1 && !text(902, 'PAGE902'), 'Missing search recovery precondition')
    await search('PAGE902')
    await until('Search retrieved text after initial failure', active)
    expect(text(902, 'PAGE902') && attempts[902] === 2 && all('.lg-text-layer', slot(902)).length === 1,
      'A successful search did not provide the missing text layer')
  })

  await test('explicit-over-progress', async d => {
    const { doc, requests } = gated(d)
    d.mount({ doc, initialPage: 901, progress: progress() })
    await d.waitForVisibleCanvas(901)
    expect(requests[0] === 901 && new Set(requests).size <= 5, 'Explicit jump lost to progress')
    click('[aria-label="上一页"]')
    await d.waitForVisibleCanvas(900)
    expect((await d.selectAndCopy(900)).includes('DEEPANCHOR'), 'Cannot select after previous')
    key('m')
    await until('Single mode', () => d.api?.mode === 'single' && slots().length === 1)
    key('ArrowRight')
    await d.waitForVisibleCanvas(901)
    key('m')
    await until('Continuous mode', () => d.api?.mode === 'continuous')
    await d.waitForVisibleCanvas(901)
  })
  await test('late-progress', async d => {
    const late = Promise.withResolvers()
    d.cleanup.push(() => late.resolve(progress()))
    const { doc, requests } = gated(d)
    d.mount({ doc, progress: late.promise })
    await until('Parallel document URL and API', () => d.api && d.commands.includes('document_url'))
    d.api.goToPage(42)
    await d.waitForVisibleCanvas(42)
    expect(requests[0] === 42, 'Blocked by late progress')
    late.resolve(progress('single', 900, 1.5))
    await frame()
    await frame()
    expect(currentPage() === 42 && !d.stats.progress.includes(900), 'Progress retook viewport')
  })
  await test('explicit-before-blocked-progress', async d => {
    const late = Promise.withResolvers()
    const stale = progress('continuous', 900, 2)
    d.cleanup.push(() => late.resolve(stale))
    const { doc, requests } = gated(d)
    d.mount({ doc, initialPage: 901, progress: late.promise, observe: true,
      settings: { 'reader.defaultMode': 'single', 'reader.defaultScale': '1.25' } })
    await d.waitForVisibleCanvas(901)
    await d.waitForExact(901, 1.25)
    expect(d.commands.includes('progress_get') && requests[0] === 901, 'Explicit target waited for saved progress')
    expect(d.api.mode === 'single' && d.api.scale === 1.25 && slots().length === 1,
      'Explicit target lost reading defaults')
    late.resolve(stale)
    await frame()
    await frame()
    await frame()
    expect(currentPage() === 901 && d.api.mode === 'single' && d.api.scale === 1.25,
      'Late saved mode, scale or page took over explicit navigation')
    expect(!d.stats.progress.includes(900), 'Saved stale page during explicit navigation')
    await d.waitForExact(901, 1.25)
    return { activePage: currentPage(), mode: d.api.mode, scale: d.api.scale }
  })
  await test('no-progress-and-settings', async d => {
    const { doc } = gated(d)
    d.mount({ doc, progress: null, settings: { 'reader.defaultMode': 'single', 'reader.defaultScale': '1.25' } })
    await d.waitForVisibleCanvas(1)
    await until('Settings', () => d.api?.mode === 'single' && d.api.scale === 1.25)
    await jump(1200)
    await d.waitForVisibleCanvas(1200)
    expect($('[aria-label="下一页"]').disabled, 'Next page enabled on last page')
  })
  await test('optional-progress-failure', async d => {
    const { doc } = gated(d)
    d.mount({ doc, ipc: { progress_get: async () => { throw { code: 'E_INTERNAL' } } } })
    await d.waitForVisibleCanvas(1)
    expect($('[aria-label="上一页"]').disabled, 'Previous page enabled on first page')
  })
  for (const retry of [true, false]) {
    await test(retry ? 'bad-target-retry' : 'bad-target-skip', async d => {
      const { doc } = gated(d)
      const getPage = doc.getPage.bind(doc)
      let broken = true
      doc.getPage = async n => {
        if (n === 900 && broken) throw Object.assign(Error('page unavailable'), { code: 'E_INTERNAL' })
        return getPage(n)
      }
      doc.getOutline = async () => { throw Error('outline unavailable') }
      d.mount({ doc, progress: progress() })
      const button = await until('Recoverable target error', () => all('button').find(el => el.textContent === '重试'))
      if (retry) {
        broken = false
        click(button)
        await d.waitForVisibleCanvas(900)
      }
      d.nextPage()
      await d.waitForVisibleCanvas(901)
      expect(!$('.lg-reader-failed'), 'Optional outline closed the document')
    })
  }
  await test('hidden-resize', async d => {
    const root = $('#root')
    const restore = () => root.style.removeProperty('display')
    d.cleanup.push(restore)
    root.style.display = 'none'
    const { doc } = gated(d)
    d.mount({ doc, progress: progress(), viewport: { width: 0, height: 0, dpr: devicePixelRatio } })
    await until('URL while hidden', () => d.commands.includes('document_url'))
    await frame()
    expect(!d.stats.progress.includes(1), 'Saved first page while hidden')
    restore()
    await d.waitForVisibleCanvas(900)
    expect(!d.stats.progress.includes(1), 'Saved first page at restore')
  })
  await test('old-session-A-B-A', async d => {
    const late = Promise.withResolvers()
    d.cleanup.push(late.resolve)
    const first = gated(d)
    const getPage = first.doc.getPage.bind(first.doc)
    first.doc.getPage = async n => {
      const page = await getPage(n)
      if (n === 900) await late.promise
      return page
    }
    d.mount({ doc: first.doc, progress: progress() })
    await until('Start A', () => first.requests.includes(900))
    const other = gated(d)
    other.doc.docId = 8
    d.mount({ doc: other.doc, documentId: 8, progress: { ...progress('single', 12), documentId: 8 } })
    await d.waitForVisibleCanvas(12)
    const fresh = gated(d)
    d.mount({ doc: fresh.doc, progress: progress('single', 901) })
    await d.waitForVisibleCanvas(901)
    late.resolve()
    await frame()
    await frame()
    expect(currentPage() === 901 && !d.stats.progress.includes(900), 'Late session reclaimed progress')
    expect(!active() && all('.lg-page canvas').every(c => c.dataset.testPage === '901'), 'Old session attached')
  })
  await test('reopen-with-outstanding-paint', async d => {
    const gate = Promise.withResolvers()
    d.cleanup.push(gate.resolve)
    const old = gated(d)
    old.release()
    const getPage = old.doc.getPage.bind(old.doc)
    let pending = 0, canceled = 0, delivered = 0
    old.doc.getPage = async n => {
      const page = await getPage(n)
      const render = page.render.bind(page)
      page.render = req => {
        const task = render(req)
        // Simulate a decoder that cannot stop after the final copy has begun.
        return {
          cancel() { ++canceled },
          promise: task.promise.then(async canvas => {
            canvas.dataset.old = '1'
            ++pending
            await gate.promise
            ++delivered
            return canvas
          }),
        }
      }
      return page
    }
    d.mount({ doc: old.doc, progress: progress('single') })
    await until('Old decoder in flight', () => pending)
    await search('DEEPANCHOR')
    await until('Old search overlay', active)
    const fresh = gated(d)
    d.mount({ doc: fresh.doc, progress: progress('single') })
    await d.waitForVisibleCanvas(900)
    gate.resolve()
    await until('Late decoder resolved', () => delivered === pending)
    await frame()
    await frame()
    expect(canceled === pending, 'Outstanding rendering was not canceled')
    expect(!active() && !$('.lg-docsearch'), 'Old search remained on reopened document')
    expect(!$('.lg-page canvas[data-old]'), 'Late bitmap attached to reopened document')
    return { pending, canceled, delivered }
  })
  await test('selection-pinning', async d => {
    const { doc } = gated(d)
    d.mount({ doc, progress: progress('continuous', 6, 0.5) })
    await d.waitForVisibleCanvas(6)
    await until('Three loaded text layers', () => [5, 6, 7].every(n => text(n, 'PAGE' + n)))
    const selection = getSelection()
    const start = text(5, 'PAGE5').firstChild
    const end = text(7, 'PAGE7').firstChild
    selection.setBaseAndExtent(end, end.length, start, 0)
    const contents = selection.toString()
    const check = label => {
      expect(/PAGE5[\s\S]*PAGE6[\s\S]*PAGE7/.test(selection.toString()), 'Lost selection at ' + label)
      expect(selection.toString() === contents && !contents.includes('加载中'), 'Selection contaminated at ' + label)
      expect(selection.anchorNode.parentElement.closest('[data-page]').dataset.page === '7', 'Reversed selection at ' + label)
    }
    check('creation')
    await frame()
    reader().scrollTop = reader().scrollHeight
    await until('Scroll away', () => currentPage() > 1190)
    check('scroll')
    key('+')
    await until('Zoom', () => d.api?.scale === 0.6)
    await frame()
    check('zoom')
    selection.removeAllRanges()
    await until('Release pins', () => slots().every(n => n > 1190))
  })
}
