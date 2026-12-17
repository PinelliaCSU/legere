// Loopback counterpart of the PDF protocol. Deliberately return bad validators
// or ranges in selected cases. Keep only per-request counters, never PDF bytes.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const scenarios = new Set(['normal', 'legacy', 'compact', 'first', 'later', 'changed', 'abort', 'conflict',
  'fallback-changed', 'stress', 'live-fallback', 'live-changed', 'live-abort', 'live-burst', 'live-burst-abort',
  'weak-tag', 'missing-tag', 'short-body', 'bad-total', 'stress-first-retry', 'stress-later-retry',
  'stress-permanent', 'stress-replaced', 'frequent', 'raw-normal', 'raw-retry', 'raw-short',
  'raw-permanent', 'raw-replaced', 'raw-abort', 'raw-double'])
const limit = 8 * 1024 * 1024

export function rangeServer(samples) {
  const runs = new Map()
  const sources = new Map()
  return async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
    const test = searchParams.get('case')
    if (!scenarios.has(test)) return res.writeHead(404).end()
    const stress = test.startsWith('stress') || test === 'frequent'
    const raw = test.startsWith('raw-')
    const route = stress ? 'background-12000.pdf' : raw ? 'raw-35mp.pdf' : 'range-1200.pdf'
    const live = test.startsWith('live-')
    const name = test === 'compact' || live ? 'compact-1200.pdf' : route
    if (!sources.has(name)) sources.set(name, await readFile(join(samples, stress || raw ? 'extra' : 'transport', name)))
    const pdf = sources.get(name)
    if (!runs.has(test)) runs.set(test, { requests: [], held: 0, peak: 0, size: pdf.length })
    const run = runs.get(test)
    if (pathname === '/transport/stats') {
      if (test === 'frequent') {
        const { size, peak, requests } = run
        return res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' }).end(JSON.stringify({
          size, peak, count: requests.length, ranges: requests.filter(r => r.status === 206).length,
          bytes: requests.reduce((sum, r) => sum + r.bytes, 0),
        }))
      }
      return res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' }).end(JSON.stringify(run))
    }
    if (live && pathname === '/transport/advance' && req.method === 'POST') {
      run.advancedAt = run.requests.length
      return res.writeHead(204).end()
    }
    if (pathname !== '/transport/' + route) return res.writeHead(404).end()
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range)
    const start = match ? Number(match[1]) : 0
    const end = match ? Number(match[2]) + 1 : pdf.length
    if (end > pdf.length || end <= start || (req.headers.range && (!match || end - start > limit))) {
      run.requests.push({ status: 416, start, end, bytes: 0 })
      return res.writeHead(416).end()
    }
    const index = run.requests.length
    const record = { status: match ? 206 : 200, start, end, bytes: 0, aborted: false }
    run.requests.push(record)
    res.on('close', () => {
      run.held -= record.bytes
      record.aborted = !res.writableFinished
    })
    const advanced = run.advancedAt != null
    // Select a byte within the image, independent of each implementation's
    // request size and of the order used for the page tree or xref.
    const marker = 12 * 1024 * 1024
    const targeted = raw && match && start <= marker && end > marker
    const firstTry = targeted && !run.injected
    if (targeted) run.injected = true
    const other = raw && match && start <= 20 * 1024 * 1024 && end > 20 * 1024 * 1024
    const otherFirstTry = other && !run.otherInjected
    if (other) run.otherInjected = true
    if (test === 'abort' || (test === 'raw-abort' && raw && match && start <= 16 * 1024 * 1024 && end > marker)
        || (['live-abort', 'live-burst-abort'].includes(test) && advanced)) {
      res.setTimeout(10_000, () => res.destroy())
      return
    }
    if (test === 'conflict') {
      record.status = 409
      return res.writeHead(409).end()
    }
    const fault = test === 'stress-first-retry' ? 0 : 1
    const repeated = index > fault && run.requests[fault].start === start && run.requests[fault].end === end
    const rawFailure = targeted && (test === 'raw-permanent' || firstTry && ['raw-retry', 'raw-replaced'].includes(test))
      || test === 'raw-double' && (firstTry || otherFirstTry)
    if (rawFailure || (match && test.startsWith('stress-') && index === fault) || (test === 'stress-permanent' && repeated)) {
      record.status = 503
      return res.writeHead(503).end()
    }
    const badHeader = test === 'first' && index === 0 || ['later', 'fallback-changed'].includes(test) && index > 0
      || test === 'live-fallback' && advanced
    const changed = test === 'changed' && index > 0 || test === 'fallback-changed' && !match
      || test === 'live-changed' && advanced || test === 'stress-replaced' && repeated
      || test === 'raw-replaced' && targeted && !firstTry
    const total = test === 'bad-total' && !index ? pdf.length + 1 : pdf.length
    if (match) res.setHeader('Content-Range', 'bytes ' + (badHeader ? 1 : start) + '-' + (end - 1) + '/' + total)
    if (test !== 'missing-tag' || index) {
      const weak = test === 'weak-tag' && !index
      res.setHeader('ETag', weak ? 'W/"revision-1"' : changed ? '"revision-2"' : '"revision-1"')
    }
    record.bytes = end - start - Number(test === 'short-body' && !index || test === 'raw-short' && firstTry)
    run.held += record.bytes
    run.peak = Math.max(run.peak, run.held)
    res.writeHead(record.status, {
      'Content-Length': record.bytes, 'Content-Type': 'application/pdf',
      'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
    })
    if (test === 'live-burst' && advanced) {
      res.flushHeaders()
      await new Promise(resolve => setTimeout(resolve, 80))
    }
    if (!res.destroyed) res.end(pdf.subarray(start, start + record.bytes))
  }
}
