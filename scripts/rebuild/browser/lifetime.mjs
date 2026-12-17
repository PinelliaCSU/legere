import { fixture, progress } from './driver.jsx'
import { $, all, covered, currentPage, expect, frame, key, reader, slot, text, until } from './dom.mjs'

// Instrument only the global/reader listeners and timers of this disposable page.
// React delegation is attached once to #root, so warm it before measuring.
function observeLifetime() {
  const events = []
  const trace = e => events.push(e.detail)
  sessionStorage.setItem('legere.perf', '1')
  window.addEventListener('legere:perf', trace)
  const watched = []
  const observers = new Set()
  const timers = new Set()
  const add = EventTarget.prototype.addEventListener
  const remove = EventTarget.prototype.removeEventListener
  const resize = window.ResizeObserver
  const interval = window.setInterval
  const clear = window.clearInterval
  const capture = options => typeof options === 'boolean' ? options : !!options?.capture
  const find = (target, type, cb, opts) => watched.findIndex(e => e.target === target
    && e.type === type && e.cb === cb && e.capture === capture(opts))
  EventTarget.prototype.addEventListener = function (type, cb, opts) {
    if ((this === document || this === window || this.classList?.contains('lg-reader')) &&
        cb && !opts?.once && find(this, type, cb, opts) < 0) {
      watched.push({ target: this, type, cb, capture: capture(opts), signal: opts?.signal })
    }
    return add.call(this, type, cb, opts)
  }
  EventTarget.prototype.removeEventListener = function (type, cb, opts) {
    const i = find(this, type, cb, opts)
    if (i >= 0) watched.splice(i, 1)
    return remove.call(this, type, cb, opts)
  }
  window.ResizeObserver = class extends resize {
    observe(...args) { observers.add(this); super.observe(...args) }
    disconnect() { observers.delete(this); super.disconnect() }
  }
  window.setInterval = (...args) => {
    const handle = interval(...args)
    timers.add(handle)
    return handle
  }
  window.clearInterval = handle => {
    timers.delete(handle)
    clear(handle)
  }
  return {
    events,
    verify() {
      const live = watched.filter(e => !e.signal?.aborted)
      expect(live.length === 0, 'Leaked listeners: ' + live.map(e => e.type))
      expect(observers.size === 0, 'Leaked ResizeObserver')
      expect(timers.size === 0, 'Leaked progress interval')
    },
    restore() {
      EventTarget.prototype.addEventListener = add
      EventTarget.prototype.removeEventListener = remove
      window.ResizeObserver = resize
      window.setInterval = interval
      window.clearInterval = clear
      window.removeEventListener('legere:perf', trace)
      sessionStorage.removeItem('legere.perf')
    },
  }
}

export async function lifetime(test) {
  await test('anchor-correction', async d => {
    const beforePage = Promise.withResolvers()
    const input = fixture()
    d.cleanup.push(input.release, beforePage.resolve)
    const getPage = input.doc.getPage.bind(input.doc)
    input.doc.getPage = async n => {
      const page = await getPage(n)
      if (n === 899) {
        await beforePage.promise
        page.geometry.heightPt = 1739
      }
      return page
    }
    d.mount({ doc: input.doc, progress: progress() })
    await d.waitForVisibleCanvas(900)
    await until('Neighbor measurement', () => input.requests.includes(899))
    reader().scrollBy(91, 110)
    await frame()
    await frame()
    const rect = slot(900).getBoundingClientRect()
    const left = rect.left + .4 * rect.width
    const top = rect.top + .45 * rect.height
    beforePage.resolve()
    await until('Late measured neighbor', () => text(899, 'PAGE899'))
    await frame()
    const updated = slot(900).getBoundingClientRect()
    const dx = updated.left + .4 * updated.width - left
    const dy = updated.top + .45 * updated.height - top
    expect(currentPage() === 900 && Math.abs(dx) <= 1 && Math.abs(dy) <= 1, 'Anchor drift ' + [dx, dy])
    return { dx, dy }
  })
  await test('close-ten-times', async d => {
    const warmup = fixture()
    d.mount({ doc: warmup.doc, progress: progress() })
    await d.waitForVisibleCanvas(900)
    d.unmount()
    const monitor = observeLifetime()
    let disposals = 0
    try {
      for (let i = 0; i < 10; i++) {
        const input = fixture()
        const dispose = input.doc.dispose
        input.doc.dispose = () => { ++disposals; return dispose() }
        d.mount({ doc: input.doc, progress: progress(i % 2 ? 'continuous' : 'single') })
        await d.waitForVisibleCanvas(900)
        key('f', { ctrlKey: true })
        await until('Search open', () => $('.lg-docsearch'))
        reader().dispatchEvent(new WheelEvent('wheel', { cancelable: true, ctrlKey: true, deltaY: -2 }))
        await frame()
        d.unmount()
        await frame()
        monitor.verify()
        expect(disposals === i + 1, 'Document not disposed exactly once')
        expect(!all('canvas').length, 'Canvas still attached')
      }
      await new Promise(resolve => setTimeout(resolve, 200))
      monitor.verify()
      const closed = new Set()
      for (const e of monitor.events) {
        if (e.event === 'closed') closed.add(e.session)
        else expect(!closed.has(e.session), 'Late event after close ' + e.event)
      }
      return { disposals, closes: closed.size }
    } finally { monitor.restore() }
  })
  await test('rapid-turns', async d => {
    const input = fixture()
    d.cleanup.push(input.release)
    d.mount({ doc: input.doc, progress: progress('single') })
    await d.waitForVisibleCanvas(900)
    let checkedCanvases = 0
    for (const [action, count] of [['PageDown', 25], ['PageUp', 15]]) {
      for (let i = 0; i < count; ++i) {
        key(action)
        await frame()
        for (const canvas of all('.lg-page canvas')) {
          ++checkedCanvases
          expect(canvas.dataset.testPage === canvas.closest('[data-page]').dataset.page, 'Canvas belongs to another page')
        }
      }
    }
    await d.waitForVisibleCanvas(910)
    await until('Final page coverage', () => covered(910))
    expect(all('.lg-page').length === 1, 'Stale single-page slots')
    return { turns: 40, checkedCanvases }
  })
}
