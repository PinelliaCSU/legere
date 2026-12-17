// Reproduce the pre-packed frequent-search control in a new temporary tree.
// The on-disk source, transport, scheduler and dependency installation stay unchanged.
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { subject: { type: 'string', default: '.' } } })
const subject = resolve(values.subject)
const view = await readFile(join(subject,'src/reader/ReaderView.tsx'),'utf8')
const packedLayer = view.includes('activePage.ranges : null}')
const changes = {
  'src/reader/ReaderView.tsx': [
    ['stepOccurrence, type SearchCursor', 'stepOccurrence, type DocSearchHit, type SearchCursor'],
    ['import { packHit, unpackRanges, type PackedHit } from "./search/packed-hits";\n', ''],
    ['PackedHit', 'DocSearchHit', 3],
    ['found.push(packHit(page));', 'found.push(page);'],
    ['  const activeRanges = useMemo(() => activePage ? unpackRanges(activePage.ranges) : EMPTY_RANGES, [activePage]);\n', ''],
    ['? activeRanges : EMPTY_RANGES', '? activePage.ranges : EMPTY_RANGES'],
  ],
  'src/reader/search/doc-search.ts': [
    ['export function stepOccurrence(\n  pages: readonly { pageNo: number; ranges: { length: number } }[], cursor: SearchCursor, delta: 1 | -1,\n)',
      'export function stepOccurrence(pages: DocSearchHit[], cursor: SearchCursor, delta: 1 | -1)'],
  ],
}
if (packedLayer) {
  // Current layers consume deltas directly. In the control, retain ordinary
  // JS pairs for all results and adapt only the highlighted page at the UI
  // boundary, so both runs use exactly the same highlighting implementation.
  changes['src/reader/ReaderView.tsx'] = [
    ['stepOccurrence, type SearchCursor', 'stepOccurrence, type DocSearchHit, type SearchCursor'],
    ['import { packHit, type PackedHit }', 'import { packHit }'],
    ['PackedHit','DocSearchHit',3],
    ['found.push(packHit(page));','found.push(page);'],
    ['  }, [activeHit, hits]);',
      '  }, [activeHit, hits]);\n  const adapted = useMemo(() => activePage ? packHit(activePage).ranges : null, [activePage]);'],
    ['? activePage.ranges : null}', '? adapted : null}'],
  ]
  delete changes['src/reader/search/doc-search.ts']
}
const controls = new Map()
for (const [path, rules] of Object.entries(changes)) {
  const source = await readFile(join(subject, path), 'utf8')
  let control = source.replaceAll('\r\n', '\n')
  for (const [before, after, expected = 1] of rules) {
    const parts = control.split(before)
    if (parts.length !== expected + 1) throw Error('Source differs from the audited reader in ' + path)
    control = parts.join(after)
  }
  controls.set(path, source.includes('\r\n') ? control.replaceAll('\n', '\r\n') : control)
}
const root = resolve('.tmp/rebuild')
await mkdir(root, { recursive: true })
const dest = await mkdtemp(join(root, 'browser-unpacked-'))
for (const path of ['src', 'public', 'fixtures', 'src-tauri/icons', 'src-tauri/tauri.conf.json', 'tsconfig.json', 'package.json']) {
  await cp(join(subject, path), join(dest, path), {
    recursive: true,
    filter: path => packedLayer || !['packed-hits.ts', 'packed-hits.test.ts'].includes(basename(path)),
  })
}
for (const [path, source] of controls) await writeFile(join(dest, path), source)
console.log(dest)
