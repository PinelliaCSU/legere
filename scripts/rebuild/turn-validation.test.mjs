import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkTurns, noIntermediate } from './turn-validation.mjs'

const sample = {
  mode:'rapid', stride:1, steps:100, framesMs:{n:100}, start:900, final:1000,
  lag:0, gap:0, settleMs:22, peakSlots:1, peakCacheBytes:256*1024**2,
  blank:8, currentBlank:8, seenPages:92, pagesCommitted:93, maxCommitsPerPage:2,
  intermediatePages:91, intermediateCommits:92, shownAndCommitted:91,
  finalProof:{page:1000,visible:1,stale:0,gap:0,textMatched:true,consecutive:2},
}
test('one hundred steps require a real intermediate page in both observations',()=>{
  checkTurns(sample)
  assert.throws(()=>checkTurns({...sample,shownAndCommitted:0}),new RegExp(noIntermediate))
  const terminal = {...sample,blank:100,currentBlank:100,seenPages:0,pagesCommitted:1,
    intermediatePages:0,intermediateCommits:0,shownAndCommitted:0}
  assert.throws(()=>checkTurns(terminal),new RegExp(noIntermediate))
  checkTurns(terminal,{diagnostic:true})
  checkTurns({...terminal,finalProof:undefined},{historical:true})
})
test('a stale page, a shortened repeat or incomplete final proof invalidates the journey',()=>{
  const repeat = {...sample,mode:'repeat',stride:4,framesMs:{n:400},blank:32,currentBlank:32}
  checkTurns(repeat)
  for (const bad of [{currentBlank:38},{framesMs:{n:399}},{seenPages:91},
    {peakCacheBytes:sample.peakCacheBytes+1},{lag:1},{final:999},{shownAndCommitted:99}]) {
    assert.throws(()=>checkTurns({...repeat,...bad}))
  }
  for (const bad of [{visible:0},{stale:1},{gap:2},{textMatched:false},{consecutive:1}]) {
    assert.throws(()=>checkTurns({...sample,finalProof:{...sample.finalProof,...bad}}))
  }
})
test('intermediate counts respect the common set of pages, even in diagnostics',()=>{
  checkTurns({...sample,shownAndCommitted:84})
  for (const bad of [{shownAndCommitted:83},{peakCacheBytes:-1},{settleMs:Infinity},
    {gap:-1,finalProof:{...sample.finalProof,gap:-1}},{maxCommitsPerPage:1.1}]) {
    assert.throws(()=>checkTurns({...sample,...bad},{diagnostic:true}))
  }
})
