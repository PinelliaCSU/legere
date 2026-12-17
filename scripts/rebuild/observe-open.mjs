// Keep the acceptance deadline independent of any post-failure diagnostics.
// A late first frame is still useful for measuring the actual wait and for
// driving the identical interactions, but cannot turn into a passing sample.
import assert from 'node:assert/strict'

export async function observeOpen({ wait, evaluate, delay }) {
  const read = () => evaluate('window.__reading')
  const done = async () => {
    try {
      return await evaluate('!!window.__reading?.exact || performance.now() > window.__reading?.first + 2100')
    } catch {
      return false // during document navigation
    }
  }
  const deadlineMs = 12000
  let failure
  try {
    await wait('page and exact tiles', done, deadlineMs)
  } catch (error) {
    if (error.message !== 'Timeout during page and exact tiles') throw error
    const observed = await read()
    if (!observed || !Array.isArray(observed.requests)) throw error
    failure = {
      openDeadlineMiss: true,
      deadline: { limitMs: deadlineMs, first:observed.first, reader:observed.reader,
        slots:observed.peakSlots, gap:observed.uncoveredPx, longTasks:observed.longTasks },
    }
    // Freeze a failed sample before continuing. If there isn't even a first
    // frame, obtain diagnostics only. A stalled application aborts the run.
    if (!observed.first) await wait('diagnostic after missed open deadline',done,90000)
  }
  await delay(400)
  const current = await read()
  if (!failure) return current
  assert(current?.first>0,'Missing diagnostic first frame')
  const { exact, covered, ...metrics } = current
  return { ...metrics,...failure,afterDeadline:{ first:current.first,exact,covered } }
}

export function checkOpenDeadline(record) {
  assert(!record.openDeadlineMiss,'Timeout during page and exact tiles')
}
