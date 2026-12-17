// Optional, untimed diagnostics for the generated 900 -> 1000 journey.
// Record only aggregate counters, page numbers and relative times.
(() => {
  const rows=[]
  const ranges=[]
  const at=()=>+performance.now().toFixed(2)
  let page=900
  let row
  const event = ({detail:d}) => {
    if (!row) return
    if (d.event==='layout') {
      row.known ??= d.known
      row.pending ??= d.pendingMeasurements
    }
    if (d.event==='measure') row.measure.push(d.pageNo-page)
    if (d.event==='tile-start' || d.event==='tile-ready') {
      const ready=d.event==='tile-ready'
      row[ready?'ready':'start'].push(d.pageNo-page)
      row.tiles.push([+(d.time-row.time).toFixed(2),ready?1:0,d.pageNo-page,d.scale])
    }
    if (d.event==='tile-cancel') row.canceled++
    if (d.event==='canvas') row.paint ??= +(d.time-row.time).toFixed(2)
    if (d.event==='selectable') row.text ??= +(d.time-row.time).toFixed(2)
  }
  const key=e=>{
    if (e.key!=='ArrowRight') return
    row={page:++page,time:at(),measure:[],start:[],ready:[],tiles:[],canceled:0}
    rows.push(row)
  }
  window.__turnRequest=(header,start)=>{
    if (!header || !row) return
    const m=header.match(/^bytes=(\d+)-(\d+)$/)
    if (!m) return
    const rec={page,at:start,start:+m[1],end:+m[2]+1}
    ranges.push(rec)
    return rec
  }
  window.addEventListener('keydown',key,true)
  window.addEventListener('legere:perf',event)
  window.__turnSummary=async ()=>{
    window.removeEventListener('keydown',key,true)
    window.removeEventListener('legere:perf',event)
    delete window.__turnRequest
    // Stop adding samples at the final exact frame. An already recorded
    // speculative request may still need to receive its headers.
    const deadline=performance.now()+3000
    while (ranges.some(r=>!r.status) && performance.now()<deadline) {
      await new Promise(resolve=>setTimeout(resolve,10))
    }
    if (!ranges.every(r=>r.status===206)) throw Error('Incomplete range profile')
    return {rows,ranges}
  }
})()
