// Exercise the measurement contract without launching an application.
import assert from 'node:assert/strict'
import { observeOpen, checkOpenDeadline } from './observe-open.mjs'

const run = async ({ atLimit, failed, diagnosticFailure, final, error }) => {
  const calls = []
  let delayDone = false
  const observed = await observeOpen({
    evaluate: async expression => {
      if (expression==='window.__reading') return delayDone ? final : atLimit
      assert.match(expression,/first \+ 2100/)
      return !failed || calls.length>1
    },
    wait: async (name, predicate, limit) => {
      calls.push(limit)
      if (error) throw error
      if (!await predicate() || diagnosticFailure) throw Error('Timeout during '+name)
    },
    delay: async ms => { assert.equal(ms,400);delayDone=true },
  })
  assert.equal(calls[0],12000)
  assert.equal(calls.length,failed && !atLimit.first?2:1)
  return observed
}

const timely = { requests:[900],first:308,exact:325,covered:324 }
const good = await run({ final:timely })
assert.deepEqual(good,timely)
checkOpenDeadline(good)
for (const atLimit of [{ requests:[],peakSlots:0 },{ requests:[],first:10792.2,peakSlots:1200,uncoveredPx:8.795 }]) {
  const first = atLimit.first ?? 14821
  const late = await run({ atLimit,failed:true,final:{ ...timely,first,covered:15101,exact:15120 } })
  assert.throws(()=>checkOpenDeadline(late),/Timeout during page and exact tiles/)
  assert.equal(late.first,first)
  assert.equal(late.exact,undefined)
  assert.equal(late.covered,undefined)
  assert.equal(late.deadline.first,atLimit.first)
  assert.deepEqual(late.afterDeadline,{ first,covered:15101,exact:15120 })
}
await assert.rejects(run({failed:true}),/Timeout during page and exact tiles/)
await assert.rejects(run({failed:true,atLimit:{requests:[]},diagnosticFailure:true}),/diagnostic after missed/)
await assert.rejects(run({error:Error('Test application exited')}),/Test application exited/)
console.log('Open deadline checks passed (timely, 2 late, missing probe, stalled, exited)')
