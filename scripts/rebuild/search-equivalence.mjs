// Compare all actual PDF.js UTF-16 ranges, snippets, origin offsets and cursor
// transitions between the original and current reader. Keep timing separate:
// these full comparisons and additional scans would change the benchmark.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'
import { buildPdf } from '../bench/gen-pdf.mjs'

const old = resolve(process.argv[2] || '.tmp/rebuild/base')
const current = resolve(process.argv[3] || '.')
assert.notEqual(old,current)
const sha = data => createHash('sha256').update(data).digest('hex')
const input = buildPdf({ pages:300 }).buffer
const origins = [{pageNo:1,topY:Infinity},{pageNo:157,topY:405},{pageNo:300,topY:0}]
const words = [['viewport',1136],['cache',1182],['range request',15],['viewport',1136]]
const rows = []
const sourceHashes = []
for (const root of [old,current]) {
  const server = await createServer({ root,configFile:false,logLevel:'error',
    optimizeDeps:{ noDiscovery:true,include:[] },server:{ middlewareMode:true,hmr:false,watch:null } })
  const task = getDocument({data:Uint8Array.from(input),verbosity:0})
  try {
    const entry = '/src/reader/search/doc-search.ts'
    sourceHashes.push(sha(await readFile(join(root,entry))))
    const api = await server.ssrLoadModule(entry)
    const { buildTextContent,toTextItem } = await server.ssrLoadModule('/src/pdf-engine/text-content.ts')
    const codec = root===current && await server.ssrLoadModule('/src/reader/search/packed-hits.ts')
    const pdf = await task.promise
    assert.equal(pdf.numPages,300)
    const text = []
    for (let n=1;n<=pdf.numPages;n++) {
      const page = await pdf.getPage(n)
      const items = (await page.getTextContent()).items.filter(i=>typeof i.str==='string')
      text.push(buildTextContent(items.map(toTextItem),items.map(i=>i.hasEOL)))
    }
    const cache = api.createSearchTextCache()
    let index = 0
    for (const origin of origins) for (const [query,count] of words) {
      const scan = async limit => {
        const found = []
        for await (const result of api.scanFromOrigin(pdf.numPages,origin,query,n=>Promise.resolve(text[n-1]),
          ()=>false,cache,limit)) found.push(result)
        return found
      }
      const hits = await scan(Infinity)
      const pages = hits.map(t=>t.page)
      const targets = pages.flatMap(p=>p.ranges.map((_,rangeIndex)=>({pageNo:p.pageNo,rangeIndex})))
      assert.equal(targets.length,count)
      const navigable = codec ? pages.map(codec.packHit) : pages
      for (let i=0;i<count;i++) for (const delta of [1,-1]) {
        assert.deepEqual(api.stepOccurrence(navigable,targets[i],delta),targets[(i+delta+count)%count])
      }
      const row = { originPage:origin.pageNo,topY:Number.isFinite(origin.topY)?origin.topY:'top',
        query,pages:hits.length,hits:count,cursorSteps:count*2,sha256:sha(JSON.stringify(hits)) }
      if (codec) {
        const strip = await scan(60)
        assert.deepEqual(strip,hits.map((h,i)=>i<60?h:{...h,page:{...h.page,snippet:''}}))
        for (const [i,p] of navigable.entries()) {
          const ranges = []
          codec.visitRanges(p.ranges,0,p.ranges.length,0,(start,end)=>ranges.push([start,end]))
          assert.deepEqual(ranges,pages[i].ranges)
        }
        assert.deepEqual(row,rows[index])
      } else rows.push(row)
      index++
    }
    assert(cache.used<=8*1024**2)
  } finally {
    await task.destroy()
    await server.close()
  }
}
assert.notEqual(...sourceHashes)
console.log(JSON.stringify({node:process.version,pages:300,fixtureSha256:sha(input),sourceHashes,rows},null,2))
