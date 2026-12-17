import assert from 'node:assert/strict'
import test from 'node:test'
import { frameCollector, traceScroll } from './frame-trace.mjs'

const samples = Array.from({length:241},(_,i)=>[10*i,0.1])
function fixture(prefix='mark-') {
  const base = {pid:4,tid:7,ph:'X'}
  const events = [{...base,name:'thread_name',ph:'M',args:{name:'CrRendererMain'}}]
  for (let i=0;i<241;i++) {
    const ts = 500+10000*i
    events.push({...base,ts,ph:'R',cat:'blink.user_timing',name:prefix+i})
    if (i===240) break
    events.push(
      {...base,ts,name:'FireAnimationFrame',dur:3000},
      {...base,ts:ts+500,name:'FunctionCall',dur:2000,args:{url:'sensitive'}},
      {...base,ts:ts+2000,ph:'B',name:'RunMicrotasks'},
      {...base,ts:ts+2500,ph:'B',name:'Private label'},
      {...base,ts:ts+2700,ph:'E'},
      {...base,ts:ts+4000,ph:'E'},
      {...base,ts:ts+9500,name:'TimerFire',dur:1000},
      {...base,ts,name:'FunctionCall',dur:9000,tid:8},
      {...base,ts,name:'FunctionCall',dur:9000,pid:8})
  }
  return events
}

test('merges overlapping renderer intervals, splits across frames and discards trace details',()=>{
  const collector = frameCollector('mark-')
  const rows = fixture()
  collector.add(rows.slice(0,5))
  collector.add(rows.slice(5))
  const report = collector.finish(samples)
  assert.equal(report.observedHz,100)
  assert.equal(report.counts.FunctionCall,240)
  assert.deepEqual(report.scriptMs,{n:240,p50:4.5,p95:4.5,max:4.5})
  assert.deepEqual(report.directMs,{n:240,p50:3.5,p95:3.5,max:3.5})
  assert(report.frames.every(row=>row.frameMs===10 && row.markerGapMs===10))
  assert.deepEqual(report.frames[239].spansUs,[[0,4000],[9500,10000]])
  assert.doesNotMatch(JSON.stringify(report),/sensitive|Private label|pid|tid|mark-/)
})

test('incomplete, duplicated and mixed-source traces fail closed',()=>{
  for (const mutate of [
    rows=>rows.pop(),
    rows=>rows.push(rows[1]),
    rows=>{rows[1].tid=99},
    rows=>{rows[0].args.name='Worker'},
    rows=>{rows[2].name='Layout'},
  ]) {
    const collector = frameCollector('mark-')
    const rows = fixture()
    mutate(rows)
    collector.add(rows)
    assert.throws(()=>collector.finish(samples))
  }
})

test('trace loss and failed journeys stop tracing and clean up the probe',async()=>{
  for (const fail of ['loss','journey',null]) {
    const connection = new EventTarget(), calls = []
    let prefix, cleaned = false
    const evaluate = async code=>{
      if (code==='window.__finishFrameMarks()') {
        cleaned = true
        return samples
      }
      prefix=code.match(/"(legere-scroll-[^"]+)"/)[1]
    }
    const send = async method=>{
      calls.push(method)
      if (method!=='Tracing.end') return
      const message=(method,params)=>connection.dispatchEvent(new MessageEvent('message',
        {data:JSON.stringify({method,params})}))
      message('Tracing.dataCollected',{value:fixture(prefix)})
      message('Tracing.tracingComplete',{dataLossOccurred:fail==='loss'})
    }
    const run = async ()=>{
      if (fail==='journey') throw Error('journey failed')
      return {mode:'scroll',framesMs:{n:240}}
    }
    const result=traceScroll({send,connection,evaluate,run})
    if (fail) await assert.rejects(result,fail==='loss'?/lost events/:/journey failed/)
    else assert.equal((await result).frameTrace.overhead.markTotalMs,24.1)
    assert.deepEqual(calls,['Tracing.start','Tracing.end'])
    assert(cleaned)
  }
})
