// A short destination and a tall neighbour can occupy opposite ends of
// the same viewport. Resolve the neighbour only after the first exact paint.
import { blockedDocument } from './deep-resume.mjs'
import { progress } from './driver.jsx'
import { currentPage, expect, frame, jump, reader, select, slot, text, until, visible } from './dom.mjs'

const short = 180, tall = 1400

export async function lateGeometry(test) {
  for (const action of ['resume', 'last', 'jump', 'redirect', 'scroll', 'zoom']) {
    await test('late-neighbour-' + action, async d => {
      const target = action === 'last' ? 1200 : 900
      const delayed = action === 'last' ? target - 1 : target + 1
      const book = blockedDocument(d.makeCanvas, 1200, page => ({
        widthPt: 500, heightPt: page === delayed ? tall : short,
      }))
      const gate = Promise.withResolvers()
      d.cleanup.push(book.release, gate.resolve)
      let waiting = false
      const getPage = book.doc.getPage.bind(book.doc)
      book.doc.getPage = async page => {
        if (page === delayed) {
          waiting = true
          await gate.promise
        }
        return getPage(page)
      }
      const start = action === 'jump' ? 700 : target
      d.mount({ doc: book.doc, progress: progress('continuous', start, 1), observe: true })
      await d.waitForExact(start, 1)
      if (start !== target) {
        await jump(target)
        await d.waitForExact(target, 1)
      }
      const host = reader()
      const top = page => slot(page)?.getBoundingClientRect().top - host.getBoundingClientRect().top
      await until('Centre lies in the unmeasured neighbour', () => waiting &&
        top(delayed) < host.clientHeight / 2 && top(delayed) + short > host.clientHeight / 2)
      let destination = target
      if (action === 'redirect') {
        await jump(940)
        destination = 940
      } else if (action === 'scroll') {
        host.scrollTop += 540
        destination = 904
      } else if (action === 'zoom') {
        destination = 902
        const point = slot(destination).getBoundingClientRect()
        const accepted = host.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, ctrlKey: true, deltaY: -500,
          clientX: point.left + point.width / 2, clientY: point.top + point.height / 2,
        }))
        expect(!accepted, 'Reader did not consume the anchored zoom')
        await until('Zoom moved the target off screen', () => d.api.scale > 2.9 && !visible(slot(target)))
      }
      const scale = d.api.scale
      await d.waitForExact(destination, scale)
      const label = destination === 900 ? 'DEEPANCHOR' : 'PAGE' + destination
      const title = await until('Selectable destination', () => text(destination, label))
      expect(select(title) === label, 'Could not select the destination')
      await frame()
      const state = () => ({ page: currentPage(), top: top(destination), height: host.scrollHeight })
      const before = d.stats.before = state()
      gate.resolve()
      const growth = Math.round(tall * scale) - Math.round(short * scale)
      await until('Delayed geometry was applied', () => host.scrollHeight >= before.height + growth - 1)
      await frame()
      await frame()
      window.dispatchEvent(new PageTransitionEvent('pagehide'))
      const after = d.stats.after = state()
      expect(after.page === destination && d.api.currentPage === destination, 'Late geometry changed the reading page')
      expect(d.stats.progress.at(-1) === destination, 'Late geometry changed saved progress')
      expect(Math.abs(after.top - before.top) <= 1, 'Late geometry moved the active page')
      expect(getSelection().toString() === label && title.isConnected, 'Selection lost during correction')
      await d.waitForExact(destination, scale)
    })
  }
}
