// Optional, independent diagnostic for the 240-step release WebView scroll.
// Work only on the already verified test target. Never retain trace arguments,
// stack traces, URLs, process ids or machine timestamps in the output.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const steps = 240
const direct = new Set(['EvaluateScript','EvaluateModule','FunctionCall','RunMicrotasks',
  'V8.RunMicrotasks','V8.Execute'])
// Include the outer browser callback as a conservative wall-time estimate.
// This includes time synchronously spent in native code, e.g. forcing layout.
// It excludes unrelated rendering work and work on other threads.
const callbacks = new Set(['EventDispatch','FireAnimationFrame','TimerFire','FireIdleCallback',
  'RunPostTaskCallback','FirePostTaskCallback','XHRReadyStateChange','XHRLoad'])
const round = value => +value.toFixed(4)
function stats(samples) {
  const data = samples.toSorted((a,b) => a-b)
  assert(data.length && data.every(x=>Number.isFinite(x) && x>=0))
  const at = q => round(data[Math.ceil(q * data.length) - 1])
  return { n:data.length,p50:at(.5),p95:at(.95),max:at(1) }
}

// Chromium may nest callbacks inside other duration events. Merge in the
// trace clock before splitting at the frame boundaries so time is counted once.
function merge(intervals) {
  const result = []
  for (const [start,end] of intervals.toSorted((a,b) => a[0]-b[0])) {
    const last = result.at(-1)
    if (last && start<=last[1]) last[1] = Math.max(last[1],end)
    else result.push([start,end])
  }
  return result
}
function split(intervals,marks) {
  const frames = Array.from({length:steps},()=>[])
  let i = 0
  for (const [start,end] of merge(intervals)) {
    while (i<steps && start>=marks[i+1]) i++
    for (let n=i;n<steps && end>marks[n];n++) {
      const lo = Math.max(start,marks[n]), hi = Math.min(end,marks[n+1])
      if (hi>lo) frames[n].push([lo-marks[n],hi-marks[n]])
    }
  }
  return frames
}

export function frameCollector(prefix) {
  const marks = [], entries = [], names = new Map()
  let events = 0
  function add(chunk) {
    events += chunk.length
    for (const e of chunk) {
      const thread = e.pid + '/' + e.tid
      const {name,ph,ts,dur} = e
      if (ph==='M' && name==='thread_name') {
        names.set(thread,/^(Cr)?RendererMain$/.test(e.args?.name))
      } else if (name?.startsWith(prefix) && e.cat?.includes('blink.user_timing')) {
        marks.push({ thread,ts,index:Number(name.slice(prefix.length)) })
      } else if (ph==='X' || ph==='B' || ph==='E') {
        const keep = direct.has(name) || callbacks.has(name)
        // Pair B/E using the complete synchronous stack, even for unknown
        // names. An end record need not repeat its begin record's name.
        if (keep || ph!=='X') entries.push({thread,ph,ts,dur,name:keep ? name : undefined})
      }
    }
  }
  function finish(samples) {
    assert.equal(marks.length,steps+1,'Incomplete or duplicate scroll marks')
    assert.equal(samples.length,marks.length)
    marks.sort((a,b)=>a.index-b.index)
    const target = marks[0].thread
    if (names.has(target)) assert(names.get(target),'Expected renderer main thread')
    const boundaries = marks.map(({thread,ts,index},i)=>{
      assert.equal(index,i)
      assert.equal(thread,target,'Scroll changed renderer thread')
      assert(Number.isFinite(ts) && (!i || ts>marks[i-1].ts))
      assert(i===0 || samples[i][0]>samples[i-1][0])
      return ts
    })
    const all = [], inner = [], counts = {}, stack = []
    const record = (name,start,end)=>{
      if (!name || start>=boundaries.at(-1) || end<=boundaries[0]) return
      assert(Number.isFinite(start) && Number.isFinite(end) && end>=start,'Invalid duration event')
      counts[name] = (counts[name]??0)+1
      all.push([start,end])
      if (direct.has(name)) inner.push([start,end])
    }
    const main = entries.filter(e=>e.thread===target).sort((a,b)=>a.ts-b.ts)
    for (const e of main) {
      if (e.ph==='B') stack.push(e)
      else if (e.ph==='E') {
        const from = stack.pop()
        if (from) record(from.name,from.ts,e.ts)
      } else record(e.name,e.ts,e.ts+e.dur)
    }
    assert(!stack.some(e=>e.name && e.ts<boundaries.at(-1)),'Incomplete renderer trace')
    assert(counts.FireAnimationFrame>=steps,'Animation frame callbacks missing')
    const outer = split(all,boundaries), core = split(inner,boundaries)
    const ms = spans=>round(spans.reduce((sum,[a,b])=>sum+b-a,0)/1000)
    const frames = outer.map((spansUs,i)=>{
      assert(core[i].length,'Missing script intervals in frame '+(i+1))
      return { frame:i+1,frameMs:round(samples[i+1][0]-samples[i][0]),
        markerGapMs:round((boundaries[i+1]-boundaries[i])/1000),
        markMs:round(samples[i][1]),scriptMs:ms(spansUs),directMs:ms(core[i]),spansUs }
    })
    const measure = key=>stats(frames.map(r=>r[key]))
    const frameMs = measure('frameMs')
    return { observedHz:round(1000/frameMs.p50),frameMs,markerGapMs:measure('markerGapMs'),
      scriptMs:measure('scriptMs'),directMs:measure('directMs'),markMs:stats(samples.map(r=>r[1])),
      events,counts,frames }
  }
  return {add,finish}
}

export async function traceScroll({send,connection,evaluate,run}) {
  const prefix = 'legere-scroll-' + randomUUID() + '-'
  const timeline = frameCollector(prefix)
  let done, error, started = false, complete = false, peakBuffer = 0, parseMs = 0
  const pending = new Promise(resolve=>{ done = resolve })
  const receive = ({data})=>{
    const before = performance.now()
    try {
      const {method,params} = JSON.parse(data)
      if (method==='Tracing.dataCollected') timeline.add(params.value)
      if (method==='Tracing.bufferUsage') peakBuffer = Math.max(peakBuffer,params.percentFull??params.value??0)
      if (method==='Tracing.tracingComplete') {
        if (params.dataLossOccurred) error = Error('Trace lost events')
        complete = true
        done()
      }
    } catch (e) {
      error = e
      done()
    } finally { parseMs += performance.now()-before }
  }
  // The marker follows each awaited rAF at a single fixed site. Record its
  // synchronous cost without subtracting it from the measured script time.
  await evaluate(`(()=>{
    const prefix=${JSON.stringify(prefix)}, samples=[]
    window.__legereFrameMark=(i,stamp)=>{
      const start=performance.now()
      performance.mark(prefix+i)
      samples.push([stamp,performance.now()-start])
    }
    window.__finishFrameMarks=()=>{
      delete window.__legereFrameMark
      delete window.__finishFrameMarks
      for(let i=0;i<samples.length;i++) performance.clearMarks(prefix+i)
      return samples
    }
  })()`)
  let turns, samples, startMs, flushMs, timer
  connection.addEventListener('message',receive)
  try {
    const start = performance.now()
    await send('Tracing.start',{categories:'-*,blink.user_timing,devtools.timeline,v8.execute,v8',
      options:'record-until-full',transferMode:'ReportEvents',bufferUsageReportingInterval:250})
    started = true
    startMs = performance.now()-start
    turns = await run()
  } finally {
    try {
      if (started) {
        const stop = performance.now()
        await send('Tracing.end',{})
        await Promise.race([pending,new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Error('Timeout flushing scroll timeline')),30000)
        })])
        flushMs = performance.now()-stop
      }
    } finally {
      clearTimeout(timer)
      connection.removeEventListener('message',receive)
      samples = await evaluate('window.__finishFrameMarks()')
    }
  }
  if (error) throw error
  assert(complete && turns.mode==='scroll' && turns.framesMs.n===steps)
  const frameTrace = timeline.finish(samples)
  frameTrace.overhead = { startMs:round(startMs),flushMs:round(flushMs),parseMs:round(parseMs),
    markTotalMs:round(samples.reduce((sum,s)=>sum+s[1],0)),peakBufferFraction:round(peakBuffer) }
  return { turns,frameTrace }
}
