// Reopen in the same production WebView without refreshing the document.
// Take live samples first. Force GC only after all cycles, except when
// explicitly running the separate --retention diagnostic.
import assert from 'node:assert/strict'
import { cpus } from 'node:os'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

function clock() {
  const snapshots = cpus().map(cpu=>cpu.times)
  return { total:snapshots.flatMap(t=>Object.values(t)).reduce((s,t)=>s+t,0),
    idle:snapshots.reduce((s,t)=>s+t.idle,0) }
}

export async function soak({ documentId, evaluate, invoke, send, wait, memory, startMonitor, cycles, retention }) {
  const probe = await readFile(new URL('./webview-probe.js',import.meta.url),'utf8')
  const turns = await readFile(new URL('./webview-turns.js',import.meta.url),'utf8')
  const shelf = 'document.querySelector(\'.lg-shelf-title[data-document-id="' + documentId + '"]\')'
  await wait('book in library',()=>evaluate('!!'+shelf))
  await startMonitor()
  await evaluate(`
    window.__target=900
    window.__pageSize=[842,595]
    window.__soak={ opens:0, closes:0, refs:[] }
    window.addEventListener("legere:perf",({detail:d})=>{
      if (d.event==="open") window.__soak.opens++
      if (d.event==="closed") window.__soak.closes++
    });
    ${probe}
  `)
  const snapshot = async () => {
    const { usedSize, embedderHeapUsedSize, backingStorageSize } = await send('Runtime.getHeapUsage',{})
    const dom = await send('Memory.getDOMCounters',{})
    const page = await evaluate(`(() => {
      const s=window.__soak
      const live=s.refs.map(ref=>ref.deref()).filter(Boolean)
      return { timeOrigin:performance.timeOrigin, opens:s.opens, closes:s.closes,
        viewport:[innerWidth,innerHeight,devicePixelRatio],
        slots:document.querySelectorAll('.lg-page').length,
        mounted:document.querySelectorAll('.lg-page canvas').length,
        sampled:s.refs.length, retained:live.length,
        pixels:live.reduce((n,c)=>n+c.width*c.height,0) }
    })()`)
    return { usedSize, embedderHeapUsedSize, backingStorageSize, dom, page, working:memory.at(-1) }
  }
  const takeRefs = () => evaluate(`document.querySelectorAll('.lg-page canvas').forEach(c=>{
    window.__soak.refs.push(new WeakRef(c))
  })`)
  const base = await snapshot()
  const runs = []
  const checkpoints = []
  for (let i=0;i<cycles;i++) {
    const cpu = clock()
    const start = memory.length
    const mode = i%2 ? 'repeat' : 'rapid'
    await invoke('progress_save',{ progress:{ documentId,pageNo:900,scrollRatio:0,
      zoom:1.5,mode:'single',updatedAt:new Date().toISOString() } })
    const t0 = performance.now()
    await evaluate(shelf+'.click()')
    await wait('ready for 100 page turns',()=>evaluate(`(() => {
      const b=window.__paper(900,[842,595,1.5])
      const text=document.querySelector('[data-page="900"] .lg-text-layer')?.textContent
      return b?.visible && !b.stale && b.gap<=1 && text?.includes('P0900')
    })()`),12000)
    const readyMs = +(performance.now()-t0).toFixed(2)
    await takeRefs()
    const trip = await evaluate('window.__turnMode='+JSON.stringify(mode)+';\n'+turns)
    assert(trip.start===900 && trip.final===1000 && trip.settleMs>0 && trip.lag===0)
    assert(trip.peakSlots===1 && trip.peakCacheBytes<=256*1024**2)
    await takeRefs()
    await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
    await wait('back from reader',()=>evaluate('!document.querySelector(".lg-reader") && !!'+shelf))
    const savedPage = await wait('stored last page',async()=>{
      const n = (await invoke('progress_get',{documentId}))?.pageNo
      return n===1000 && n
    })
    // Clear only instrumentation arrays. Application caches and GC stay untouched.
    await evaluate(`['requests','transport','longTasks','layoutMs'].forEach(k=>{window.__reading[k].length=0})`)
    await delay(1600)
    const home = await snapshot()
    assert.equal(home.page.timeOrigin,base.page.timeOrigin)
    assert(home.page.opens===i+1 && home.page.closes===i+1)
    assert.deepEqual(home.page.viewport,base.page.viewport,'Viewport changed during the soak')
    assert(home.page.slots===0 && home.page.mounted===0)
    const samples = memory.slice(start)
    assert(samples.length>10 && samples.every(m=>m.children>1))
    const finish = clock()
    const busyPercent = +(100*(1-(finish.idle-cpu.idle)/(finish.total-cpu.total))).toFixed(1)
    runs.push({ readyMs,trip,home,savedPage,busyPercent,samples:samples.length,
      peakHost:Math.max(...samples.map(s=>s.hostBytes)),
      peakWebview:Math.max(...samples.map(s=>s.webViewBytes)) })
    console.log(mode,i+1,trip.blank,home.working.webViewBytes,home.page.retained)
    if (retention && (i+1)%10===0) {
      await send('HeapProfiler.collectGarbage',{})
      await delay(1000)
      const check = await snapshot()
      assert(check.working.webViewPrivate>0 && check.working.rendererPrivate>0)
      checkpoints.push(check)
      console.log('retention',i+1,check.page.retained,check.dom.jsEventListeners,check.working.webViewPrivate)
    }
  }
  await delay(3000)
  const rest = await snapshot()
  await send('HeapProfiler.collectGarbage',{})
  await delay(1000)
  const collected = await snapshot()
  for (const sample of [...checkpoints,rest,collected]) {
    assert.deepEqual(sample.page.viewport,base.page.viewport)
  }
  return { base,runs,rest,collected,...(retention ? {checkpoints} : {}) }
}
