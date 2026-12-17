import { verifyDeepResume } from './deep-resume.mjs'
import { createLegereDriver, progress } from './driver.jsx'
import { navigation, zoomTarget } from './navigation.mjs'
import { find } from './find.mjs'
import { pdfs } from './pdfs.mjs'
import { deepGesture, performanceCases, slowGesture } from './performance.mjs'
import { lifetime } from './lifetime.mjs'
import { quality } from './quality.mjs'
import { transport } from './transport.mjs'
import { $, all, elapsed, expect, frame, ink, slots, text } from './dom.mjs'

const params = new URLSearchParams(location.search)
const suite = params.get('suite')
const known = ['all', 'deep', 'mixed', 'navigation', 'find', 'pdfs', 'perf', 'lifetime', 'quality', 'app', 'range',
  'slow', 'continuous', 'long', 'stress', 'burst', 'audit', 'pressure', 'preferences', 'texts', 'frequent', 'modal',
  'interactions', 'raw', 'prediction', 'turns', 'retirement', 'dense', 'zoom-target', 'late-geometry']
if (suite.split(',').some(name => !known.includes(name))) throw Error('Unknown suite ' + suite)
performance.setResourceTimingBufferSize(1500)
const report = { suite, browser: navigator.userAgent, dpr: devicePixelRatio, results: [], failures: [] }
const requested = suite.split(',')
const enabled = name => requested.includes('all') || requested.includes(name)
window.addEventListener('error', e => report.failures.push({ error: e.message }))
window.addEventListener('unhandledrejection', e => report.failures.push({ error: String(e.reason) }))

async function test(name, run) {
  const driver = createLegereDriver()
  const t = performance.now()
  try {
    const data = await run(driver)
    report.results.push({ name, ...data, ...driver.stats, ms: elapsed(t) })
  } catch (err) {
    report.failures.push({ name, ...driver.stats, ms: elapsed(t), error: err.message,
      badStatus: $('.lg-reader-failed')?.textContent, slots: slots().slice(0, 8) })
  } finally {
    driver.unmount()
    await frame()
    expect(!all('.lg-page').length, 'Retained page slots after closing ' + name)
  }
}

if (enabled('deep')) {
  for (const mode of ['continuous', 'single']) {
    await test('gate-' + mode, driver => verifyDeepResume(driver, mode))
  }
}
if (enabled('mixed')) {
  for (const mode of ['continuous', 'single']) {
    await test('mixed-' + mode, async driver => {
      driver.mount({ pdf: 'reader/mixed-1200.pdf', progress: progress(mode), observe: true })
      await driver.waitForVisibleCanvas(900)
      await driver.waitForExact(900, 1.5)
      expect((await driver.selectAndCopy(900)).includes('DEEPANCHOR'), 'No deep selection')
      const pixels = ink(900, text(900, 'DEEPANCHOR'), true)
      expect(pixels > 100, 'Missing red title underneath text layer')
      driver.nextPage()
      await driver.waitForVisibleCanvas(901)
      await driver.waitForExact(901, 1.5)
      expect(!driver.stats.progress.includes(1), 'Wrong progress saved during resume')
      expect(driver.stats.distinctAtFirst <= 5, 'Excessive initial page requests')
      return { titlePixels: pixels, slotsAfterNext: slots().length }
    })
  }
}
if (enabled('navigation')) await navigation(test)
else if (requested.includes('zoom-target')) await test('zoom-target', zoomTarget)
if (enabled('preferences')) await (await import('./preferences.mjs')).preferences(test)
if (enabled('find')) await find(test)
if (enabled('pdfs')) await pdfs(test)
if (enabled('perf')) await performanceCases(test)
if (enabled('slow')) await slowGesture(test)
if (enabled('continuous')) await deepGesture(test)
if (enabled('lifetime')) await lifetime(test)
if (enabled('quality')) await quality(test)
if (enabled('range')) await transport(test)
else if (enabled('burst')) await (await import('./range-burst.mjs')).burst(test)
if (enabled('long')) await (await import('./long.mjs')).longCases(test)
if (enabled('audit')) await (await import('./audit.mjs')).audit(test)
if (enabled('pressure')) await (await import('./audit.mjs')).pressure(test)
if (enabled('texts')) await (await import('./audit.mjs')).blockedText(test)
if (enabled('stress')) {
  report.stressFixture = params.has('stress')
  if (report.stressFixture) await (await import('./long.mjs')).stress(test)
}
if (enabled('app')) await (await import('./app.jsx')).appCases(test)
if (enabled('modal')) await (await import('./app.jsx')).modalCases(test)
if (enabled('interactions')) await (await import('./interactions.mjs')).interactionCases(test)
if (requested.includes('raw')) await (await import('./raw.mjs')).raw(test)
if (requested.includes('prediction')) await (await import('./prediction.mjs')).prediction(test)
if (requested.includes('turns')) await (await import('./turns.mjs')).turns(test)
if (requested.includes('retirement')) await (await import('./turns.mjs')).retirement(test)
if (requested.includes('dense')) await (await import('./dense.mjs')).dense(test)
if (requested.includes('late-geometry')) await (await import('./late-geometry.mjs')).lateGeometry(test)
// This test uses its own browser flags, memory measurements and 12k-page scan.
if (suite === 'frequent') await (await import('./frequent.mjs')).frequent(test)
await frame()
await fetch('/report/' + location.hash.slice(1), { method: 'POST', body: JSON.stringify(report) })
