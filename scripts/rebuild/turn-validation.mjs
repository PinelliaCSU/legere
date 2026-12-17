// A correct page number and a sharp last page can hide a completely blank
// journey. Check both target canvases at the sampling boundary and commits.
import assert from 'node:assert/strict'

export const noIntermediate = 'No intermediate page shown and committed during the 100 turns'

export function checkTurns(t, { historical = false, diagnostic = false } = {}) {
  const stride = { rapid:1, repeat:4 }[t.mode]
  assert(stride && t.stride===stride && t.steps===100 && t.framesMs.n===stride*100)
  assert(t.start===900 && t.final===1000 && t.lag===0 && t.gap>=0 && t.gap<=1)
  assert(Number.isFinite(t.settleMs) && t.settleMs>0)
  assert(t.peakSlots===1 && t.peakCacheBytes>=0 && t.peakCacheBytes<=256*1024**2)
  const { blank, currentBlank, seenPages, pagesCommitted, intermediatePages, intermediateCommits } = t
  assert([blank,currentBlank,seenPages,pagesCommitted].every(n=>Number.isInteger(n) && n>=0))
  assert.equal(blank,currentBlank,'Unexpected canvas belonging to a different page')
  const visible = t.framesMs.n - blank
  assert(seenPages<=visible && visible<=stride*seenPages)
  assert(pagesCommitted>0 && Number.isInteger(t.maxCommitsPerPage) && t.maxCommitsPerPage>0)
  if (historical) return
  const proof = t.finalProof
  assert(proof.page===1000 && proof.visible>0 && proof.stale===0 && proof.gap===t.gap &&
    proof.textMatched===true && proof.consecutive===2)
  for (const n of [intermediatePages,intermediateCommits]) assert(Number.isInteger(n) && n>=0 && n<=99)
  assert(seenPages>=intermediatePages && seenPages<=intermediatePages+1)
  assert(pagesCommitted>=intermediateCommits)
  assert(Number.isInteger(t.shownAndCommitted) && t.shownAndCommitted>=0 &&
    t.shownAndCommitted<=Math.min(intermediatePages,intermediateCommits))
  if (!diagnostic) assert(t.shownAndCommitted>0 && pagesCommitted>1,noIntermediate)
  // Both sets are drawn from the same 99 page numbers. A corrupted overlap
  // can otherwise turn a token success into an apparently valid run.
  assert(intermediatePages+intermediateCommits-t.shownAndCommitted<=99)
}
