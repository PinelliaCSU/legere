// Standalone WebView2 probe for the 1,200-page mixed and plate books at 150%.
// Observe transient canvases separately from the exact final raster.
(async mode => {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const round = x => +x.toFixed(2)
  function stats(data) {
    if (!data.length) return null
    const v = [...data].sort((a,b)=>a-b)
    const at = p => round(v[Math.ceil(v.length*p)-1])
    return { n:data.length, p50:at(.5), p95:at(.95), max:at(1) }
  }
  function size(n) {
    if (n===901) return [1440,720]
    if (n===902) return [792,612]
    if (n===900 || n%23===0) return [842,595]
    if (n%17===0) return [1224,792]
    if (n%7===0) return [612,792]
    return [595,842]
  }
  const reader = document.querySelector('.lg-reader')
  const page = () => Number(reader.querySelector('.lg-page-capsule b')?.textContent)
  const rapid = mode!=='scroll'
  // Typical key repeat on this 120 Hz machine, plus the one-key-per-frame
  // stress case. Keep all 100 steps and inspect every intervening frame.
  const stride = mode==='repeat'?4:1
  const metrics = { mode, steps:rapid?100:240, start:page(), peakSlots:0,
    stride, blank:0, currentBlank:0, lag:0, peakCanvasBytes:0, peakMounted:0, seenPages:0 }
  const layout = [], frames = [], handlers = [], longTasks = [], commits = new Map()
  const counts = {measure:0,selectable:0,'tile-start':0,'tile-ready':0,'tile-cancel':0}
  const observe = ({ detail:d }) => {
    if (Object.hasOwn(counts,d.event)) counts[d.event]++
    if (d.event==='layout') layout.push(d.ms)
    if (d.event==='canvas') commits.set(d.pageNo,(commits.get(d.pageNo)??0)+1)
    if (d.event==='viewport') {
      metrics.peakCacheBytes = Math.max(metrics.peakCacheBytes??0,d.bitmapBytes)
      metrics.peakInFlightPixels = Math.max(metrics.peakInFlightPixels??0,d.inFlightPixels)
    }
  }
  const observer = new PerformanceObserver(list=>{
    for (const task of list.getEntries()) longTasks.push(task.duration)
  })
  observer.observe({ type:'longtask' })
  window.addEventListener('legere:perf',observe)
  let prev = await frame(), last
  window.__legereFrameMark?.(0,prev)
  const start = performance.now()
  const rect = reader.getBoundingClientRect()
  const seen = new Set()
  let ready
  // Include the first frame after the final key, even for the 4-frame
  // repeat cadence. Confirm on a second frame but time the first.
  const finalPage = () => {
    const n = page()
    const status = window.__paper(n,[...size(n),1.5])
    const text = reader.querySelector('[data-page="'+n+'"] .lg-text-layer')?.textContent
    if (status) metrics.gap = status.gap
    if ((rapid?n===1000:n>900) && status?.visible && !status.stale && status.gap<=1 &&
        text?.includes('P'+String(n).padStart(4,'0'))) {
      if (ready?.n===n) {
        metrics.settleMs = round(ready.time-last)
        metrics.finalProof = { page:n, visible:status.visible, stale:status.stale, gap:status.gap,
          textMatched:text.includes('P'+String(n).padStart(4,'0')), consecutive:2 }
        return true
      }
      ready = { n, time:performance.now() }
    } else {
      ready = undefined
      delete metrics.settleMs
    }
    return false
  }
  for (let i=0;i<metrics.steps*stride;i++) {
    if (!(i%stride)) {
      last = performance.now()
      if (rapid) window.dispatchEvent(new KeyboardEvent('keydown',{ key:'ArrowRight',cancelable:true }))
      else reader.scrollTop += 32
      handlers.push(performance.now()-last)
    }
    const now = await frame()
    window.__legereFrameMark?.(i+1,now)
    frames.push(now-prev)
    prev = now
    const current = page()
    if (rapid && current!==901+Math.floor(i/stride)) metrics.lag++
    // Avoid forcing layout on every off-screen page in the old reader.
    let bytes = 0, visible = false, target = false
    const canvases = reader.querySelectorAll('.lg-page canvas')
    for (const canvas of canvases) {
      if (!canvas.width || !canvas.height) continue
      bytes += canvas.width*canvas.height*4
      const r = canvas.getBoundingClientRect()
      if (r.bottom>rect.top && r.top<rect.top+reader.clientHeight &&
          r.right>rect.left && r.left<rect.left+reader.clientWidth) {
        visible = true
        if (+canvas.closest('.lg-page').dataset.page===current) target = true
      }
    }
    if (!visible) metrics.blank++
    if (!target) metrics.currentBlank++
    else seen.add(current)
    metrics.peakMounted = Math.max(metrics.peakMounted,canvases.length)
    metrics.peakCanvasBytes = Math.max(metrics.peakCanvasBytes,bytes)
    metrics.peakSlots = Math.max(metrics.peakSlots,reader.querySelectorAll('.lg-page').length)
    if (rapid && i>=(metrics.steps-1)*stride) finalPage()
  }
  metrics.elapsedMs = round(performance.now()-start)
  metrics.seenPages = seen.size
  if (rapid) {
    // Freeze the intersection before waiting for the final raster.
    const intermediate = n => n > metrics.start && n < metrics.start + metrics.steps
    const committed = Array.from(commits.keys()).filter(intermediate)
    metrics.intermediatePages = Array.from(seen).filter(intermediate).length
    metrics.intermediateCommits = committed.length
    metrics.shownAndCommitted = committed.filter(n=>seen.has(n)).length
  }
  metrics.framesMs = stats(frames)
  metrics.over25Ms = frames.filter(ms=>ms>25).length
  metrics.over50Ms = frames.filter(ms=>ms>50).length
  metrics.handlerMs = stats(handlers)
  // The last physical scroll event may be delivered one frame after input.
  // Recheck page, coverage, source dimensions and actual text on two frames.
  do {
    await frame()
    if (finalPage()) break
  } while (performance.now()-last<3000)
  metrics.final = page()
  metrics.layoutMs = stats(layout)
  longTasks.push(...observer.takeRecords().map(t=>t.duration))
  metrics.longTasks = stats(longTasks)
  metrics.counts = counts
  metrics.pagesCommitted = commits.size
  metrics.maxCommitsPerPage = Math.max(0,...commits.values())
  observer.disconnect()
  window.removeEventListener('legere:perf',observe)
  return metrics
})(window.__turnMode)
