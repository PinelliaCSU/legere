import { RenderSchedulerImpl } from '@subject/render'
import { blockedDocument } from './deep-resume.mjs'
import { fixture, progress } from './driver.jsx'
import { $, all, click, currentPage, expect, frame, ink, jump, key, reader, search, slot, until, visible } from './dom.mjs'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const flush = () => window.dispatchEvent(new PageTransitionEvent('pagehide'))
const message = kind => $('[data-progress-error="' + kind + '"]')
function retry(kind, expected) {
  const warning = message(kind)
  const button = warning?.querySelector('button')
  return warning?.textContent.includes(expected) && button?.textContent.includes('重试')
    && !button.disabled && button.checkVisibility({ checkVisibilityCSS: true, opacityProperty: true }) && button
}

async function failedProgress(test) {
  for (const action of ['exit', 'retry', 'jump']) {
    await test('read-progress-' + action, async d => {
      let reads = 0
      d.mount({ pdf: 'reader/short-12.pdf', ipc: {
        progress_get: async () => {
          if (++reads === 1) throw { code: 'E_INTERNAL' }
          return progress('single', 4)
        },
      } })
      await d.waitForVisibleCanvas(1)
      await frame()
      const button = retry('read', '上次进度读取失败')
      d.stats.warning = !!button
      if (action === 'exit') {
        await delay(1100)
        d.stats.writesBeforeClose = d.stats.progress.slice()
        flush()
        d.unmount()
        await frame()
        expect(!d.stats.progress.length, 'Overwrote unread progress with default page on tick or close')
      } else if (action === 'retry') {
        expect(button, 'Missing retry after progress read failed')
        click(button)
        await d.waitForVisibleCanvas(4)
        await frame()
        expect(reads === 2 && d.api.mode === 'single' && d.api.scale === 1.5, 'Retry did not restore saved reading state')
      } else {
        await jump(6)
        await d.waitForVisibleCanvas(6)
        await frame()
        flush()
        expect(d.stats.progress.length > 0 && d.stats.progress.every(n => n === 6), 'Could not save intentional navigation')
      }
      d.stats.reads = reads
      expect(!d.stats.progress.includes(1), 'Saved page 1 after failed read')
      expect(button, 'Progress read error was invisible')
      expect(!message('read'), 'Stale read warning after recovery')
    })
  }
  for (const action of ['tick', 'retry', 'exit']) {
    await test('write-progress-' + action, async d => {
      const writes = d.stats.writes = []
      d.mount({ pdf: 'reader/short-12.pdf', progress: progress('single', 4), onProgress: value => {
        writes.push({ ...value })
        if (writes.length > 1) return Promise.resolve()
        const rejected = Promise.reject(Error('Injected progress_set failure'))
        // Keep the original rejection for the production handler. Mark it
        // observed so a broken baseline is reported against this named case.
        rejected.catch(() => {})
        return rejected
      } })
      await d.waitForVisibleCanvas(4)
      flush()
      await frame()
      await frame()
      const button = retry('write', '进度保存失败')
      d.stats.warning = !!button
      if (action === 'tick') await delay(1150)
      if (action === 'retry') {
        expect(button, 'Missing manual retry after progress write failed')
        click(button)
      }
      if (action === 'exit') d.unmount()
      await frame()
      await frame()
      expect(writes.length === 2 && writes[0].pageNo === 4 && JSON.stringify(writes[1]) === JSON.stringify(writes[0]),
        'Failed progress was not retried at the same position on ' + action)
      expect(button && !message('write'), 'Write warning missing or still visible after retry')
      flush()
      d.unmount()
      await frame()
      expect(writes.length === 2, 'Successful retry was saved again')
    })
  }
}

async function middlePan(test) {
  await test('long-middle-pan', async d => {
    const book = blockedDocument(d.makeCanvas, 12000)
    d.cleanup.push(book.release)
    d.mount({ doc: book.doc, progress: progress('continuous', 11750, 4), observe: true })
    await d.waitForVisibleCanvas(11750)
    await d.waitForExact(11750, 4)
    const host = reader()
    // Synthetic pointer IDs are not registered with the OS. Route every
    // event to the same host and emulate capture ownership only.
    let captured
    host.setPointerCapture = id => { captured = id }
    host.hasPointerCapture = id => captured === id
    host.releasePointerCapture = id => { if (id === captured) captured = undefined }
    const emit = (type, dy) => host.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: 425, clientY: 460 - dy,
      button: type === 'pointermove' ? -1 : 1, buttons: type === 'pointerup' ? 0 : 4,
      pointerId: 5, pointerType: 'mouse', isPrimary: true,
    }))
    const y = () => slot(11750).getBoundingClientRect().top
    const before = y()
    const distances = d.stats.distances = []
    expect(!emit('pointerdown', 0) && host.classList.contains('is-panning'), 'Middle pan did not start')
    for (let step = 1; step <= 10; ++step) {
      emit('pointermove', step * 20)
      await frame()
      distances.push(before - y())
    }
    emit('pointerup', 200)
    await frame()
    await frame()
    await d.waitForExact(11750, 4)
    d.stats.shift = before - y()
    expect(currentPage() === 11750 && Math.abs(d.stats.shift - 200) <= 1, 'Middle drag drift ' + d.stats.shift)
    expect(!host.classList.contains('is-panning') && captured == null, 'Middle pan did not release')
  })
}

// Resolve CSS colors with Chromium's own parser (including color-mix).
// Native WebView2 checks separately capture the actual composited pixels.
function fillAlpha(el) {
  const ctx = document.createElement('canvas').getContext('2d')
  ctx.fillStyle = getComputedStyle(el).backgroundColor
  ctx.fillRect(0, 0, 1, 1)
  let alpha = ctx.getImageData(0, 0, 1, 1).data[3] / 255
  for (let node = el; node; node = node.parentElement) alpha *= Number(getComputedStyle(node).opacity)
  return Math.round(1000 * alpha) / 1000
}
async function highlights(test) {
  for (const theme of ['light', 'dark', 'paper']) {
    await test('highlight-alpha-' + theme, async d => {
      d.mount({ pdf: 'reader/short-12.pdf', progress: progress('single', 4), observe: true,
        settings: { 'ui.theme': JSON.stringify(theme) } })
      await d.waitForVisibleCanvas(4)
      await d.waitForExact(4, 1.5)
      await until('Theme ready', () => document.documentElement.dataset.theme === theme)
      await search('BOOKLET')
      const active = await until('Active title', () => slot(4)?.querySelector('[data-active-hit]'))
      const other = await until('Other title', () => slot(4)?.querySelector('.lg-highlight-layer > :not([data-active-hit])'))
      await frame()
      const alpha = d.stats.alpha = [fillAlpha(active), fillAlpha(other)]
      const inkPixels = d.stats.inkPixels = [ink(4, active), ink(4, other)]
      expect(visible(active) && visible(other) && inkPixels.every(n => n > 20), 'Highlights miss printed words')
      expect(alpha.every(a => a > 0 && a < 1), 'Expected translucent active and regular highlights')
    })
  }
  await test('reuse-dense-highlights', async d => {
    d.mount({ pdf: 'reader/poster.pdf', progress: progress('single', 1, 1), observe: true })
    await d.waitForVisibleCanvas(1)
    const input = await search('X')
    const boxes = () => all('.lg-highlight-layer > *', slot(1))
    const active = () => slot(1)?.querySelector('[data-active-hit]')
    await until('Many highlights in one page', () => active() && boxes().length >= 288)
    await frame()
    const original = boxes()
    const retained = d.stats.retained = []
    d.stats.count = original.length
    for (let i = 0; i < 5; ++i) {
      const previous = boxes()
      const before = active()
      key('Enter', {}, input)
      await until('Next highlighted box', () => active() && active() !== before)
      await frame()
      const now = new Set(boxes())
      retained.push(previous.filter(node => now.has(node)).length)
      expect(now.size === original.length, 'Lost highlights while cycling')
    }
    expect(retained.every(count => count >= original.length - 2), 'Enter rebuilt unrelated highlights')
    key('Escape', {}, input)
    await until('Highlighter cleanup', () => !$('.lg-highlight-layer'))
  })
}

async function eviction(test) {
  await test('evicted-canvas-release', async d => {
    // Capture the live reader's public scheduler. Force pressure during
    // replacement, then remove any remaining prefetch allowance.
    let scheduler
    const proto = RenderSchedulerImpl.prototype
    const setDocument = proto.setDocument
    proto.setDocument = function (doc) {
      if (doc) scheduler = this
      return setDocument.call(this, doc)
    }
    d.cleanup.push(() => { proto.setDocument = setDocument })
    const book = fixture()
    d.cleanup.push(book.release)
    d.mount({ doc: book.doc, progress: progress('single', 6, 1), observe: true })
    await d.waitForVisibleCanvas(6)
    await d.waitForExact(6, 1)
    const retired = all('.lg-page canvas')
    const size = canvases => canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0)
    const stats = d.stats.memory = { before: size(retired) }
    stats.limit = Math.ceil(stats.before * 1.5)
    scheduler.setBudget({ cacheBytes: stats.limit, prefetchPages: 0 })
    key('+')
    await d.waitForExact(6, 1.1)
    const live = all('.lg-page canvas')
    stats.live = size(live)
    scheduler.setBudget({ cacheBytes: stats.live })
    await frame()
    await frame()
    await frame()
    stats.retired = size(retired)
    stats.cache = scheduler.metrics().bitmapBytes
    expect(stats.before && stats.live && stats.before + stats.live > stats.limit, 'Did not force bitmap eviction')
    expect(stats.cache === stats.live, 'Unexpected cache accounting')
    expect(retired.every(c => !c.isConnected && !c.width && !c.height), 'Detached evicted bitmap still retains pixels')
    expect(live.every(c => c.isConnected && c.width && c.height), 'Visible canvas was cleared')
    d.unmount()
    await frame()
    await frame()
    stats.closed = size(live)
    expect(live.every(c => !c.isConnected && !c.width && !c.height), 'Closed reader still retains pixels')
  })
}

export async function audit(test) {
  await middlePan(test)
  await failedProgress(test)
  await highlights(test)
  await eviction(test)
}

export async function pressure(test, keyboard = false) {
  await test(keyboard ? 'blocked-keyboard-navigation' : 'blocked-geometry-navigation', async d => {
    const book = fixture()
    const getPage = book.doc.getPage.bind(book.doc)
    const gate = Promise.withResolvers()
    d.cleanup.push(book.release, gate.resolve)
    const stats = d.stats.measurements = { steps: 0, labels: 0, requests: 0, peak: 0, pending: 0, released: 0 }
    book.doc.getPage = async n => {
      if (n === 700 || n === 900) return getPage(n)
      ++stats.requests
      stats.peak = Math.max(stats.peak, ++stats.pending)
      try {
        await gate.promise
        return await getPage(n)
      } finally {
        ++stats.released
        --stats.pending
      }
    }
    d.mount({ doc: book.doc, progress: progress('single', 700), observe: true })
    try {
      await d.waitForVisibleCanvas(700)
      await d.waitForExact(700, 1.5)
      for (let n = 701; n <= 800; ++n) {
        if (keyboard) key('PageDown')
        else d.api.goToPage(n)
        ++stats.steps
        await frame()
        if (currentPage() === n) ++stats.labels
      }
      d.api.goToPage(900)
      const start = performance.now()
      await d.waitForVisibleCanvas(900)
      await d.waitForExact(900, 1.5)
      expect((await d.selectAndCopy(900)).includes('DEEPANCHOR'), 'No selection before releasing stale geometry')
      stats.finalMs = Math.round((performance.now() - start) * 10) / 10
      stats.beforeRelease = stats.pending
      expect(stats.beforeRelease > 0, 'Did not hold intermediate measurements')
    } finally {
      gate.resolve()
      book.release()
      await until('Release all geometry requests', () => stats.pending === 0)
      await frame()
      await frame()
    }
    expect(currentPage() === 900 && slot(900), 'Late geometry moved the final page')
    expect(stats.released === stats.requests && !stats.pending, 'Measurements remained active')
    expect(stats.peak <= 8, 'Too many blocked geometry requests ' + stats.peak)
    if (keyboard) expect(stats.labels === 100, 'Blocked keyboard navigation lost a page label')
  })
}

export async function blockedText(test) {
  await test('blocked-text-navigation', async d => {
    const book = fixture()
    const gate = Promise.withResolvers()
    const getPage = book.doc.getPage.bind(book.doc)
    d.cleanup.push(book.release, gate.resolve)
    const stats = d.stats.extraction = { steps: 0, requests: 0, peak: 0, pending: 0, released: 0 }
    book.doc.getPage = async n => {
      const page = await getPage(n)
      if (n === 700 || n === 900) return page
      const getText = page.getTextContent.bind(page)
      page.getTextContent = async () => {
        ++stats.requests
        stats.peak = Math.max(stats.peak, ++stats.pending)
        try {
          await gate.promise
          return await getText()
        } finally {
          --stats.pending
          ++stats.released
        }
      }
      return page
    }
    d.mount({ doc: book.doc, progress: progress('single', 700), observe: true })
    try {
      await d.waitForExact(700, 1.5)
      // Each page must actually be painted, even while its text cannot settle.
      for (let n = 701; n <= 800; ++n) {
        d.api.goToPage(n)
        await d.waitForExact(n, 1.5)
        ++stats.steps
      }
      d.api.goToPage(900)
      const start = performance.now()
      await d.waitForVisibleCanvas(900)
      await d.waitForExact(900, 1.5)
      stats.beforeRelease = stats.pending
      expect((await d.selectAndCopy(900)).includes('DEEPANCHOR'), 'Text for final page was blocked')
      stats.finalMs = Math.round((performance.now() - start) * 10) / 10
      expect(stats.beforeRelease > 0, 'No intermediate extraction held')
    } finally {
      gate.resolve()
      book.release()
      await until('Release text tasks', () => !stats.pending)
      await frame()
      await frame()
    }
    expect(currentPage() === 900 && slot(900), 'Late text moved the final page')
    expect(stats.released === stats.requests && !stats.pending, 'Text tasks remained active')
    expect(stats.peak <= 8 && stats.requests <= 8, 'Unbounded or obsolete text requests ' + stats.requests)
  })
}
