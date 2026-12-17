// Node 24. Exercise both the initial rectangle splitter and the production
// hybrid with the same intersecting strips. No timers or scheduler mocks.
import assert from 'node:assert/strict'
import { previousCoverage } from '../../src/render/coverage.ts'

function split(old, missing) {
  let holes = missing.map(t => t.bounds)
  const keep = []
  for (const tile of old) {
    if (!holes.length) break
    const b = tile.bounds, next = []
    let supply = false
    for (const r of holes) {
      const x = Math.max(r.x,b.x), y = Math.max(r.y,b.y)
      const right = Math.min(r.x+r.w,b.x+b.w), bottom = Math.min(r.y+r.h,b.y+b.h)
      if (right-x <= 1e-12 || bottom-y <= 1e-12) { next.push(r); continue }
      supply = true
      if (x > r.x) next.push({...r,w:x-r.x})
      if (right < r.x+r.w) next.push({...r,x:right,w:r.x+r.w-right})
      if (y > r.y) next.push({x,y:r.y,w:right-x,h:y-r.y})
      if (bottom < r.y+r.h) next.push({x,y:bottom,w:right-x,h:r.y+r.h-bottom})
    }
    if (supply) keep.push(tile)
    holes = next
  }
  return keep
}
const box = (x,y,w,h) => ({scale:1,bounds:{x,y,w,h}})
const cases = []
for (const n of [4,16,64,128,256]) {
  const unit = .5/n
  const tiles = [
    ...Array.from({length:n},(_,i) => box(i/n,0,unit,1)),
    ...Array.from({length:n},(_,i) => box(0,i/n,1,unit)),
    box(0,0,1,1), box(0,0,1,1),
  ]
  const target = [{ ...box(0,0,1,1), scale:2 }]
  const row = { strips:2*n, initialSplitMs:[], hybridMs:[] }
  for (const name of ['A','B','B','A','A','B','B','A']) {
    const fn = name === 'A' ? split : previousCoverage
    const repeats = n < 32 ? 100 : 1
    const start = performance.now()
    let selected
    for (let i=0; i<repeats; ++i) selected = fn(tiles,target)
    const ms = (performance.now()-start)/repeats
    assert.deepEqual(selected, tiles.slice(0,-1))
    row[name === 'A' ? 'initialSplitMs' : 'hybridMs'].push(+ms.toFixed(4))
  }
  cases.push(row)
}
console.log(JSON.stringify({node:process.version,cases},null,2))
