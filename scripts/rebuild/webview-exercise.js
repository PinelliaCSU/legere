// Run inside the same isolated release WebView after the first frame.
(async () => {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const until = async (predicate, limit = 5000) => {
    const end = performance.now() + limit
    do {
      await frame()
      if (predicate()) return true
    } while (performance.now() < end)
    return false
  }
  const percentile = data => {
    if (!data.length) return null
    const sorted = [...data].sort((a,b) => a-b)
    const at = p => +sorted[Math.ceil(sorted.length*p)-1].toFixed(2)
    return { n: data.length, p50: at(.5), p95: at(.95), max: at(1) }
  }
  const reader = document.querySelector('.lg-reader')
  const target = () => reader.querySelector('[data-page="900"]')
  const page = () => Number(reader.querySelector('.lg-page-capsule b')?.textContent)
  const attrs = { steps: 0, blankFrames: 0, holeFrames: 0, peakCanvasBytes: 0,
    peakCacheBytes: 0, peakInFlightPixels: 0, peakProtectedBytes: 0, renderCalls: 0 }
  const layout = []
  let lastScale
  const listener = ({ detail }) => {
    if (detail.event === 'layout') layout.push(detail.ms)
    if (detail.event === 'tile-start') ++attrs.renderCalls
    if (detail.event === 'viewport') {
      lastScale = detail.rasterScale
      attrs.peakCacheBytes = Math.max(attrs.peakCacheBytes, detail.bitmapBytes)
      attrs.peakProtectedBytes = Math.max(attrs.peakProtectedBytes, detail.protectedBytes)
      attrs.peakInFlightPixels = Math.max(attrs.peakInFlightPixels, detail.inFlightPixels)
    }
  }
  window.addEventListener('legere:perf', listener)
  const key = (key, ctrlKey = false) => window.dispatchEvent(new KeyboardEvent('keydown',{ key, ctrlKey, cancelable:true }))
  const times = [], x = 548, y = 466
  const start = target().getBoundingClientRect()
  const u = (x-start.left)/start.width, v = (y-start.top)/start.height
  let previous = await frame(), end, scale = 1.5
  const started = performance.now()
  for (let i=0; i<60; ++i) {
    end = performance.now()
    reader.dispatchEvent(new WheelEvent('wheel', { bubbles:true, cancelable:true, ctrlKey:true,
      clientX:x, clientY:y, deltaY:-1 }))
    ++attrs.steps
    scale = Math.round(scale*Math.exp(.0022)*1000)/1000
    const t = await frame()
    times.push(t-previous)
    previous = t
    const status = window.__paper(900)
    if (!status?.visible) ++attrs.blankFrames
    if (!status || status.gap > 1) ++attrs.holeFrames
    if (status && status.width !== start.width) attrs.firstChangeMs ??= +(performance.now()-started).toFixed(1)
    attrs.peakCanvasBytes = Math.max(attrs.peakCanvasBytes,status?.bytes ?? 0)
  }
  const exact = (n,w,h,zoom) => {
    const paper = window.__paper(n,[w,h,zoom])
    return paper?.visible && !paper.stale && paper.gap <= 1 &&
      (lastScale === undefined || lastScale === zoom)
  }
  attrs.framesMs = percentile(times)
  attrs.scale = scale
  attrs.exact = await until(() => exact(900,842,595,scale), 1800)
  attrs.final = window.__paper(900,[842,595,scale])
  if (attrs.final) delete attrs.final.rectangles
  if (attrs.exact) attrs.settleMs = +(performance.now()-end).toFixed(1)
  const finish = target()?.getBoundingClientRect()
  if (finish) attrs.drift = +Math.max(Math.abs(finish.left+u*finish.width-x),Math.abs(finish.top+v*finish.height-y)).toFixed(3)
  const keyboard = performance.now()
  key('+',true)
  scale = Math.round((scale+.1)*1000)/1000
  if (await until(() => exact(900,842,595,scale),1800)) attrs.keyboardMs = +(performance.now()-keyboard).toFixed(1)
  reader.scrollLeft += 100
  await frame()
  attrs.panned = reader.scrollLeft > 0
  const next = performance.now()
  key('ArrowRight')
  attrs.next = await until(() => page() === 901 && exact(901,1440,720,scale),1800)
  if (attrs.next) attrs.nextMs = +(performance.now()-next).toFixed(1)
  attrs.page = page()
  attrs.layoutMs = percentile(layout)
  window.removeEventListener('legere:perf', listener)
  return attrs
})()
