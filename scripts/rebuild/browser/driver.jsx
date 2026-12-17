import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { createRoot } from 'react-dom/client'
import { ReaderView } from '@subject/reader/ReaderView'
import { pdfEngine } from '@subject/pdf-engine'
import { ThemeProvider } from '@subject/theme/ThemeProvider'
import '@subject/styles/global.css'
import { $, click, covered, currentPage, elapsed, expect, select, slots, text, until, visible, visibleCanvases } from './dom.mjs'
import { blockedDocument } from './deep-resume.mjs'

const realOpen = pdfEngine.openDocument.bind(pdfEngine)
const rootNode = $('#root')
const realViewport = { width: rootNode.clientWidth, height: rootNode.clientHeight, dpr: devicePixelRatio }
export function progress(mode = 'continuous', pageNo = 900, zoom = 1.5) {
  return { documentId: 7, pageNo, scrollRatio: 0, zoom, mode, updatedAt: '2026-01-01T00:00:00Z' }
}
export function makeCanvas(width, height, pageNo) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  canvas.dataset.testPage = String(pageNo)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = 'black'
  ctx.font = '25px sans-serif'
  ctx.fillText(String(pageNo), 45, 90)
  return canvas
}
export const fixture = () => blockedDocument(makeCanvas)

// Observe the actual request objects without replacing or awaiting a render,
// subscribing the React tree, or changing the scheduler's task identities.
function observeDocument(doc, requests, draws, stats, target, start) {
  const original = doc.getPage.bind(doc)
  const seen = new WeakSet()
  doc.getPage = n => {
    requests.push(n)
    const pending = original(n)
    pending.then(page => {
      if (n === target && stats.geometryMs == null) stats.geometryMs = elapsed(start)
      if (seen.has(page)) return
      seen.add(page)
      const render = page.render.bind(page)
      page.render = req => {
        stats.renders = (stats.renders ?? 0) + 1
        const task = render(req)
        task.promise.then(canvas => draws.set(canvas, { ...req, pageNo: n }), () => {})
        return task
      }
    }, () => {})
    return pending
  }
  return doc
}

export function createLegereDriver() {
  let root, signal, started = performance.now(), synthetic, api, serial = 0
  const stats = { canvasMs: {}, exactMs: {}, progress: [] }
  const requests = []
  const draws = new WeakMap()
  const cleanup = []
  const bookmarks = []
  const commands = []
  return {
    stats, makeCanvas, commands, requests, draws, bookmarks, cleanup,
    get api() { return api },
    mount({ doc, progress, viewport = realViewport, signal: outerSignal, onProgress,
      initialPage, pdf, settings = {}, documentId = 7, onOpenBook, onExit, ipc, observe = false }) {
      started = performance.now()
      signal = outerSignal
      synthetic = !!doc
      expect(viewport.width === rootNode.clientWidth && viewport.height === rootNode.clientHeight
        && viewport.dpr === devicePixelRatio, 'Wrong test viewport')
      mockWindows('main')
      mockIPC((cmd, args) => {
        commands.push(cmd)
        if (ipc?.[cmd]) return ipc[cmd](args)
        if (cmd === 'progress_get') return progress
        if (cmd === 'settings_get_all') return settings
        if (cmd === 'document_url') return { url: new URL(pdf ?? 'reader/blocked.pdf', location.origin).href }
        if (cmd === 'document_reading_history') return []
        if (cmd === 'bookmark_list') return bookmarks.slice()
        if (cmd === 'bookmark_create') {
          const item = { id: bookmarks.length + 1, ...args }
          bookmarks.push(item)
          return item
        }
      }, { shouldMockEvents: true })
      const open = doc ? async () => doc : realOpen
      pdfEngine.openDocument = observe ? async args => {
        const handle = await open(args)
        stats.documentMs = elapsed(started)
        return observeDocument(handle, requests, draws, stats, initialPage ?? progress?.pageNo ?? 1, started)
      } : open
      root ??= createRoot(rootNode)
      root.render(<ThemeProvider>
        <ReaderView key={++serial} documentId={documentId} {...(initialPage == null ? {} : { initialPage })}
          onOpenBook={onOpenBook ?? (() => {})} onExit={onExit ?? (() => {})}
          onApiReady={value => { api = value }}
          onProgress={p => { stats.progress.push(p.pageNo); return onProgress?.(p) }}
        />
      </ThemeProvider>)
    },
    async waitForVisibleCanvas(n) {
      const canvas = await until('Visible canvas ' + n, () => currentPage() === n && visibleCanvases(n)[0], signal)
      if (synthetic) expect(Number(canvas.dataset.testPage) === n, 'Wrong page canvas mounted')
      stats.canvasMs[n] = elapsed(started)
      if (requests.length && !stats.distinctAtFirst) {
        stats.distinctAtFirst = new Set(requests).size
        stats.firstRequests = [...new Set(requests)].slice(0, 8)
        stats.slotsAtFirst = slots().length
      }
    },
    async waitForExact(n, scale) {
      await until('Exact coverage page ' + n + ' at ' + scale, () => {
        const tiles = visibleCanvases(n)
        if (currentPage() !== n || !covered(n, tiles)) return false
        stats.coverageMs ??= {}
        stats.coverageMs[n] ??= elapsed(started)
        return tiles.every(c => {
          const req = draws.get(c)
          return req?.pageNo === n && Math.abs(req.scale - scale) < 1e-6
            && (req.pixelRatio ?? 1) === devicePixelRatio
            && (!req.clipBox || (req.clipBox.w === c.width && req.clipBox.h === c.height))
        })
      }, signal).catch(error => {
        stats.missing = { page: n, scale, displayScale: api?.scale, dpr: devicePixelRatio,
          geometry: $('.lg-page[data-page="' + n + '"]')?.getBoundingClientRect().toJSON(),
          view: $('.lg-reader')?.getBoundingClientRect().toJSON(),
          tiles: visibleCanvases(n).map(canvas => ({
            request: draws.get(canvas), box: canvas.getBoundingClientRect().toJSON(),
          })),
        }
        throw error
      })
      stats.exactMs[n] = elapsed(started)
    },
    async selectAndCopy(n) {
      const span = await until('Selectable text ' + n, () => {
        const candidate = text(n, 'DEEPANCHOR')
        return visible(candidate) && candidate
      }, signal)
      const selected = select(span)
      stats.selectionMs = elapsed(started)
      return selected
    },
    nextPage() { click('button[aria-label="下一页"]') },
    unmount() {
      root?.unmount()
      root = null
      // The test driver must not retain the old React dispatchers after close.
      api = undefined
      signal = undefined
      while (cleanup.length) cleanup.pop()()
      pdfEngine.openDocument = realOpen
      clearMocks()
    },
  }
}
