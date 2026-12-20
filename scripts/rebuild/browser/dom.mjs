// All coordinates below are CSS px. Keep the comparison independent of tile planning.
export const $ = selector => document.querySelector(selector)
export const all = (selector, parent = document) => [...parent?.querySelectorAll(selector) ?? []]
export const expect = (ok, why) => { if (!ok) throw Error(why) }
export const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
export const elapsed = t => Math.round((performance.now() - t) * 10) / 10
export const slot = page => $('.lg-page[data-page="' + page + '"]')
export const currentPage = () => Number($('.lg-page-capsule b')?.textContent)
export const reader = () => $('.lg-reader')
export const text = (page, token) => all('.lg-text-layer span', slot(page)).find(el => el.textContent.includes(token))
export const slots = () => all('.lg-page').map(el => Number(el.dataset.page))
export const click = selector => {
  const el = typeof selector === 'string' ? $(selector) : selector
  expect(el && !el.disabled, 'Missing or disabled ' + selector)
  el.click()
}
export function key(key, options = {}, target = document) {
  return target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }))
}
export function enter(input, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  key('Enter', {}, input)
}
export async function until(what, check, signal, timeout = 8000) {
  const started = performance.now()
  do {
    signal?.throwIfAborted()
    const value = check()
    if (value) return value
    await frame()
  } while (performance.now() - started < timeout)
  throw Error(what + ' timed out (page ' + currentPage() + ', slots ' + slots().slice(0, 10) + ')')
}
export async function jump(pageNo) {
  click('.lg-page-capsule')
  const input = await until('Jump input', () => $('.lg-reader-menu-input'))
  enter(input, String(pageNo))
}
export async function search(token) {
  if (!$('.lg-docsearch')) key('f', { ctrlKey: true })
  const input = await until('Find input', () => $('.lg-docsearch input'))
  enter(input, token)
  return input
}
export function intersection(a, b) {
  const left = Math.max(a.left, b.left)
  const right = Math.min(a.right, b.right)
  const top = Math.max(a.top, b.top)
  const bottom = Math.min(a.bottom, b.bottom)
  return right > left && bottom > top ? { left, right, top, bottom } : null
}
function innerRect(el) {
  const rect = el.getBoundingClientRect()
  const x = rect.width / el.offsetWidth
  const y = rect.height / el.offsetHeight
  const left = rect.left + el.clientLeft * x
  const top = rect.top + el.clientTop * y
  return { left, top, right: left + el.clientWidth * x, bottom: top + el.clientHeight * y }
}
function viewport() {
  return intersection(innerRect(reader()), {
    left: 0, right: innerWidth, top: $('.lg-docsearch.is-compact')?.getBoundingClientRect().bottom ?? 0, bottom: innerHeight,
  })
}
export function visible(el) {
  if (!el?.isConnected || !reader() || !el.checkVisibility({ checkVisibilityCSS: true, opacityProperty: true })) return false
  const view = viewport()
  if (!view) return false
  const page = el.closest('.lg-page')
  const box = page ? intersection(view, innerRect(page)) : view
  return !!box && !!intersection(el.getBoundingClientRect(), box)
}
export const visibleCanvases = n => all('canvas', slot(n)).filter(el => el.width && el.height && visible(el))

// Check coverage of every vertical strip, not just the four corners. Chromium
// rounds independently positioned elements to 1/64 CSS px on each edge.
export function covered(n, selected = visibleCanvases(n)) {
  const page = slot(n)
  const view = page && viewport()
  const target = view && intersection(view, innerRect(page))
  if (!target || !selected.length) return false
  const tiles = selected.map(c => intersection(target, c.getBoundingClientRect())).filter(Boolean)
  tiles.sort((a, b) => a.top - b.top)
  const xs = [target.left, ...tiles.flatMap(r => [r.left, r.right]), target.right].sort((a, b) => a - b)
  const rounding = 1 / 64
  for (let i = 1; i < xs.length; ++i) {
    if (xs[i] - xs[i - 1] <= rounding) continue
    const x = (xs[i] + xs[i - 1]) / 2
    let edge = target.top
    for (const t of tiles) {
      if (x < t.left || x > t.right) continue
      if (t.top > edge + rounding) return false
      edge = Math.max(edge, t.bottom)
    }
    if (edge + rounding < target.bottom) return false
  }
  return true
}

// Count actual non-white pixels underneath a DOM box, independent of CSS overlay.
export function ink(n, el, redOnly = false) {
  const region = el.getBoundingClientRect()
  let pixels = 0
  for (const canvas of visibleCanvases(n)) {
    const box = canvas.getBoundingClientRect()
    const area = intersection(region, box)
    if (!area) continue
    const sx = canvas.width / box.width
    const sy = canvas.height / box.height
    const { data } = canvas.getContext('2d').getImageData(
      Math.floor((area.left - box.left) * sx), Math.floor((area.top - box.top) * sy),
      Math.ceil((area.right - area.left) * sx), Math.ceil((area.bottom - area.top) * sy),
    )
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0 && (redOnly ? data[i] - data[i + 1] > 80 : data[i + 1] < 160)) ++pixels
    }
  }
  return pixels
}
export function select(span) {
  const selection = getSelection()
  const range = document.createRange()
  range.selectNodeContents(span)
  selection.removeAllRanges()
  selection.addRange(range)
  return selection.toString()
}
