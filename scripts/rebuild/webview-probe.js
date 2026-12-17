// Loaded by the isolated release test process only, before React boots.
(() => {
  sessionStorage.setItem("legere.perf", "1")
  const result = window.__reading = { requests: [], longTasks: [], layoutMs: [], peakSlots: 0, transport: [] }
  const now = () => Math.round(performance.now() * 10) / 10
  const scan = window.__pageSize?.[0] === 1000 && window.__pageSize[1] === 1400
  if (scan) result.scanTiles = { starts: [], ready: [], visible: [] }
  // Preserve the browser clock. Only a numeric id crosses the process
  // boundary. Never store a URL, a file path or the response content.
  const fetchNative = window.fetch.bind(window)
  window.fetch = async (...args) => {
    const start = now()
    // RangeSource binds fetch when opening the document. Keep the optional
    // page-turn probe inside this original wrapper so later reads are seen.
    const profile = window.__turnRequest?.(args[1]?.headers?.Range,start)
    const response = await fetchNative(...args)
    if (profile) {
      profile.status=response.status
      profile.headersMs=+(now()-start).toFixed(2)
    }
    const id = response.headers.get("x-legere-request-id")
    if (id !== null && /^\d+$/.test(id)) {
      result.transport.push({ id: Number(id), status: response.status, start, headers: now() })
    }
    return response
  }
  window.addEventListener("legere:perf", ({ detail: e }) => {
    result.session ??= e.session
    if (e.event === "source") result.sourceBytes = e.size
    if (["open", "document", "target", "measured"].includes(e.event)) result[e.event] ??= now()
    if (e.event === "layout") result.layoutMs.push(e.ms)
    if (e.event === "measure" || e.event === "target") result.requests.push(e.pageNo)
    if (scan && e.pageNo === window.__target) {
      if (e.event === "tile-start") result.scanTiles.starts.push(now())
      if (e.event === "tile-ready") result.scanTiles.ready.push(now())
    }
  })
  new PerformanceObserver(list => {
    for (const item of list.getEntries()) result.longTasks.push(Math.round(item.duration))
  }).observe({ type: "longtask" })
  // Integrate the union independently of the production tiler. Overlapping
  // old zoom levels must never hide a hole in the final raster.
  window.__paper = (n, expected) => {
    const reader = document.querySelector(".lg-reader")
    const page = reader?.querySelector('[data-page="' + n + '"]')
    if (!page) return
    const r = page.getBoundingClientRect()
    const view = reader.getBoundingClientRect()
    const border = parseFloat(getComputedStyle(page).borderLeftWidth)
    const left = Math.max(r.left + border, view.left), right = Math.min(r.right - border, view.left + reader.clientWidth)
    const top = Math.max(r.top + border,view.top), bottom = Math.min(r.bottom - border, view.top + reader.clientHeight)
    if (bottom <= top || right <= left) return
    const boxes = []
    let bytes = 0
    let stale = 0
    for (const c of page.querySelectorAll('canvas')) {
      if (!c.width || !c.height) continue
      const b = c.getBoundingClientRect()
      bytes += c.width*c.height*4
      if (expected) {
        const [w, h, scale] = expected
        // CSS endpoints rounded to the layout grid introduce < 0.25
        // physical pixel error. Compare the integer source extents.
        if (Math.round(b.width * Math.ceil(w*scale*devicePixelRatio) / (r.width-2*border)) !== c.width ||
            Math.round(b.height * Math.ceil(h*scale*devicePixelRatio) / (r.height-2*border)) !== c.height) ++stale
      }
      if (b.left < right && b.right > left && b.top < bottom && b.bottom > top) boxes.push(b)
    }
    boxes.sort((a,b) => a.top-b.top)
    const xs = [...new Set([left, right, ...boxes.flatMap(b => [Math.max(b.left,left), Math.min(b.right,right)])])].sort((a,b)=>a-b)
    let gap = 0
    for (let i=1; i<xs.length; i++) {
      let y = top
      const span = xs[i]-xs[i-1]
      for (const b of boxes) {
        if (b.left >= xs[i] || b.right <= xs[i-1]) continue
        gap += span*Math.max(0, b.top-y)
        y = Math.max(y, b.bottom)
      }
      gap += span*Math.max(0, bottom-y)
    }
    return { gap, bytes, stale, width: r.width, visible: boxes.length,
      rectangles: [[left, top, right, bottom], ...boxes.map(b => [b.left,b.top,b.right,b.bottom])] }
  }
  const check = () => {
    const reader = document.querySelector(".lg-reader")
    if (reader) {
      result.reader ??= now()
      const slots = reader.querySelectorAll(".lg-page")
      result.peakSlots = Math.max(slots.length, result.peakSlots)
      const n = window.__target
      if (Number(reader.querySelector(".lg-page-capsule b")?.textContent) === n) {
        const item = window.__paper(n, window.__pageSize && [...window.__pageSize,window.__openScale??1.5])
        if (item) {
          if (scan && item.visible !== result.scanTiles.visible.at(-1)?.count) {
            result.scanTiles.visible.push({ count: item.visible, time: now() })
          }
          if (item.visible && !result.first) {
            result.first = now()
            result.firstPages = [...new Set(result.requests)]
          }
          result.uncoveredPx = item.gap
          result.rectangles = item.rectangles
          if (item.visible && item.gap <= 1) {
            result.covered ??= now()
            if (!item.stale) result.exact ??= now()
          }
          if (reader.querySelector('[data-page="' + n + '"] .lg-text-layer span')) result.selectable ??= now()
        }
      }
    }
    if (!result.exact && (!result.first || now() < result.first + 2000) ||
      !result.selectable && now() < result.exact + 250) requestAnimationFrame(check)
  }
  requestAnimationFrame(check)
})()
