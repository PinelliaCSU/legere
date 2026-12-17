// Opt-in real PDF test. Its answer and coordinates come from the PDF operator
// stream below, independent of the search engine and the highlighter.
import { fixture, progress } from './driver.jsx'
import { $, all, elapsed, enter, expect, frame, ink, key, search, select, slot, text, until, visible } from './dom.mjs'

const columns = 200, rows = 200, count = columns * rows
const width = 1320, height = 2840
const x = i => 48 + (i % columns) * 6
const y = i => 140 + Math.floor(i / columns) * 13
const layer = () => slot(1)?.querySelector('.lg-highlight-layer')
const active = () => all('[data-active-hit]', layer())
const nodes = () => all('*', layer())
const meter = () => $('.lg-docsearch .lg-muted:last-of-type')?.textContent.trim()

// Courier advances 600 units per character. All stream and xref offsets
// are ASCII byte offsets. The browser loads this blob with real PDF.js.
function makeDocument() {
  const operators = Array.from({ length: rows }, (_, row) =>
    'BT /F1 10 Tf 1 0 0 1 48 ' + (height - y(row * columns) - 10) + ' Tm (' + 'X'.repeat(columns) + ') Tj ET\n').join('')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + width + ' ' + height + '] ' +
      '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
    '<< /Length ' + operators.length + ' >>\nstream\n' + operators + 'endstream',
  ]
  let pdf = '%PDF-1.4\n', offsets = '0000000000 65535 f \n'
  objects.forEach((body, i) => {
    offsets += String(pdf.length).padStart(10, '0') + ' 00000 n \n'
    pdf += (i + 1) + ' 0 obj\n' + body + '\nendobj\n'
  })
  const position = pdf.length
  pdf += 'xref\n0 6\n' + offsets + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + position + '\n%%EOF\n'
  return URL.createObjectURL(new Blob([pdf], { type: 'application/pdf' }))
}

function checkBox(element, left, top, w, h) {
  const origin = layer().getBoundingClientRect()
  const rect = element.getBoundingClientRect()
  const scale = origin.width / width
  const actual = [rect.left - origin.left, rect.top - origin.top, rect.width, rect.height]
  const expected = [left, top, w, h].map(v => v * scale)
  expect(actual.every((v, i) => Math.abs(v - expected[i]) <= .06),
    'Misaligned highlight ' + actual + ' expected ' + expected)
}

function color(style) {
  const ctx = document.createElement('canvas').getContext('2d')
  ctx.fillStyle = style
  ctx.fillRect(0, 0, 1, 1)
  return [...ctx.getImageData(0, 0, 1, 1).data]
}

function themeColors() {
  // The original CSS boxes are the independent reference for both colors.
  const probe = document.createElement('div')
  layer().append(probe)
  const normal = color(getComputedStyle(probe).backgroundColor)
  probe.dataset.activeHit = ''
  const selected = color(getComputedStyle(probe).backgroundColor)
  // Chromium snaps a 1 CSS px outline to integer device pixels. Compare
  // against an explicit reference rendered at this profile's actual DPR.
  probe.style.outline = '1px solid var(--lg-hit-active-border)'
  const outline = getComputedStyle(probe).outline
  const width = getComputedStyle(probe).outlineWidth
  probe.remove()
  expect(Math.abs(normal[3] - .26 * 255) < 1 && Math.abs(selected[3] - .38 * 255) < 1,
    'Unexpected highlight opacity')
  for (const box of active()) {
    const css = getComputedStyle(box)
    expect(String(color(css.backgroundColor)) === String(selected), 'Lost active fill')
    expect(parseFloat(width) > 0 && css.outlineStyle === 'solid' && css.outline === outline,
      'Active outline ' + css.outline + ' differs from ' + outline)
  }
  return { normal, selected, outline }
}

// Replay passive path data and legacy CSS geometry into a 1x alpha mask.
// Testing all 40,000 centres and row gaps catches omissions, duplicate
// drawing, a stale gap after Enter and a doubled active background.
function inspectGrid(selected) {
  const { normal } = themeColors()
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  const paths = all('svg path', layer())
  const origin = layer().getBoundingClientRect()
  expect(getComputedStyle(layer()).pointerEvents === 'none', 'Highlighter captured pointer events')
  for (const path of [paths[0], paths.at(-1)].filter(Boolean)) {
    const matrix = path.getScreenCTM()
    expect(matrix && Math.abs(matrix.a * width - origin.width) <= .06 &&
      Math.abs(matrix.d * height - origin.height) <= .06 &&
      Math.abs(matrix.e - origin.left) <= .06 && Math.abs(matrix.f - origin.top) <= .06 &&
      matrix.b === 0 && matrix.c === 0, 'Passive SVG no longer shares text-layer coordinates')
    expect(getComputedStyle(path).pointerEvents === 'none', 'Passive highlight intercepted selection')
  }
  for (const path of paths) {
    ctx.fillStyle = getComputedStyle(path).fill
    ctx.fill(new Path2D(path.getAttribute('d')))
  }
  const regular = all('div:not([data-active-hit])', layer())
  if (regular.length) {
    ctx.fillStyle = getComputedStyle(regular[0]).backgroundColor
    for (const box of regular) {
      const s = box.style
      ctx.fillRect(parseFloat(s.left), parseFloat(s.top), parseFloat(s.width), parseFloat(s.height))
    }
  }
  const data = ctx.getImageData(0, 0, width, height).data
  for (let i = 0; i < count; i++) {
    const at = 4 * ((y(i) + 5) * width + x(i) + 3)
    if (i === selected) expect(!data[at + 3], 'Active occurrence also has passive fill')
    else if (!normal.every((v, channel) => data[at + channel] === v)) throw Error('Wrong passive fill at ' + i)
    expect(!data[at + 6 * width * 4 + 3], 'Interline gap painted at ' + i)
  }
  canvas.width = canvas.height = 0
  return paths.length
}

async function visit(d, index, zoom) {
  const box = await until('Dense occurrence ' + index, () => {
    const [node] = active()
    return meter() === (index + 1) + '/' + count + ' 处' && visible(node) && node
  }, undefined, 20000)
  await d.waitForExact(1, zoom)
  checkBox(box, x(index), y(index), 6, 10)
  expect(ink(1, box) > 0, 'No printed X under hit ' + index)
}

async function grid(d) {
  const pdf = makeDocument()
  d.cleanup.push(() => URL.revokeObjectURL(pdf))
  d.mount({ pdf, progress: progress('single', 1, 1), observe: true })
  await d.waitForVisibleCanvas(1)
  await d.waitForExact(1, 1)
  const span = await until('PDF.js text', () => text(1, 'XXXX'))
  const started = performance.now()
  const input = await search('X')
  await visit(d, 0, 1)
  d.stats.firstMs = elapsed(started)
  d.stats.matches = count
  d.stats.nodes = nodes().length
  d.stats.passivePaths = inspectGrid(0)
  expect(select(span) === span.textContent && d.api.getSelectionText() === span.textContent,
    'Highlight interfered with text selection')
  getSelection().removeAllRanges()
  const retained = []
  for (const [shiftKey, index] of [[false, 1], [true, 0], [true, count - 1], [false, 0]]) {
    const before = nodes()
    const t = performance.now()
    key('Enter', { shiftKey }, input)
    await visit(d, index, 1)
    retained.push({ index, ms: elapsed(t), removed: before.filter(n => !n.isConnected).length })
    expect(retained.at(-1).removed <= 8, 'Recreated unrelated highlight blocks')
    if (index === count - 1) inspectGrid(index)
  }
  d.stats.navigation = retained
  const previousLayer = layer()
  d.api.setScale(1.5)
  await d.waitForExact(1, 1.5)
  expect(layer() === previousLayer, 'Zoom rebuilt highlight layer')
  checkBox(active()[0], x(0), y(0), 6, 10)
  key('Enter', { shiftKey: true }, input)
  await visit(d, count - 1, 1.5)
  inspectGrid(count - 1)
  enter(input, 'not-on-this-page')
  await until('Replacement query cleared dense highlights', () => !layer() && $('.lg-docsearch')?.textContent.includes('未找到'))
  key('Escape', {}, input)
  await until('Closed dense search', () => !$('.lg-docsearch') && !layer())
  expect(d.stats.nodes <= 900, '40,000 hits retained ' + d.stats.nodes + ' highlight nodes')
}

// Deliberate overlapping runs and an exact quarter turn are awkward to
// produce through font coalescing. Feed known PDF text geometry to the
// real reader, scheduler, text layer, search and cursor instead.
async function mixed(d, theme) {
  const f = fixture()
  f.release()
  f.doc.pageCount = 1
  const original = f.doc.getPage.bind(f.doc)
  const page = await original(1)
  const items = [], itemStarts = []
  let body = ''
  const add = (str, x, top, advance, angle = 0) => {
    itemStarts.push(body.length)
    items.push({ str, x, y: height - top - 10, width: advance, height: 10, fontSize: 10, angle })
    body += str + '\n'
  }
  add('AB', 48, 140, 20)
  add('CD', 48, 156, 20)
  add('AB CD', 80, 172, 50)
  add('AB CD', 95, 172, 50)
  add('AB CD', 180, 188, 50, Math.PI / 2)
  for (let row = 0; row < 60; row++) add('AB CD '.repeat(20), 48, 260 + row * 16, 1200)
  page.getTextContent = async () => ({ text: body, items, itemStarts })
  page.geometry = { widthPt: width, heightPt: height, rotation: 0 }
  f.doc.getPage = async () => page
  d.mount({ doc: f.doc, progress: progress('single', 1, 1), settings: { 'ui.theme': JSON.stringify(theme) } })
  await d.waitForVisibleCanvas(1)
  await until('Theme ' + theme, () => document.documentElement.dataset.theme === theme)
  const input = await search('AB CD')
  await until('Wrapped ranges', () => meter() === '1/1204 处' && active().length === 2)
  const [a, b] = active()
  checkBox(a, 48, 140, 20, 10)
  checkBox(b, 48, 156, 20, 10)
  d.stats.colors = themeColors()
  const normal = d.stats.colors.normal
  const paths = all('svg path', layer())
  expect(paths.every(path => String(color(getComputedStyle(path).fill)) === String(normal)),
    'Passive SVG differs from its theme')
  // Both rectangles cover (100,177). A merged non-zero path would apply
  // just one coat of translucent paint and fail this check.
  const sample = new DOMPoint(100, 177)
  const coats = paths.filter(p => p.isPointInFill(sample)).length + all('div:not([data-active-hit])', layer()).filter(box => {
    const rect = box.getBoundingClientRect(), origin = layer().getBoundingClientRect()
    return rect.left - origin.left <= 100 && rect.right - origin.left > 100 &&
      rect.top - origin.top <= 177 && rect.bottom - origin.top > 177
  }).length
  expect(coats === 2, 'Lost overlap alpha')
  for (const [i, left] of [[2, 80], [3, 95], [4, 180]]) {
    key('Enter', {}, input)
    await until('Next mixed hit', () => meter() === i + '/1204 处' && active().length === 1)
    await frame()
    checkBox(active()[0], left, i === 4 ? 198 : 172, i === 4 ? 10 : 50, i === 4 ? 50 : 10)
    expect(visible(active()[0]), 'Mixed active hit is hidden')
  }
  enter(input, 'absent')
  await until('No old boxes or SVG', () => !layer())
  d.stats.passivePaths = paths.length
  expect(paths.length > 0, 'No compact passive geometry for ordinary lines on mixed page')
}

export async function dense(test) {
  await test('dense-40000-pdf', grid)
  for (const theme of ['light', 'dark', 'paper']) {
    await test('dense-mixed-' + theme, d => mixed(d, theme))
  }
}
