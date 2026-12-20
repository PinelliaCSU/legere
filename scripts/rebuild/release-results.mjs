// Keep only aggregate results from the two explicitly isolated Rust runs.
// Do not publish compiler output, test database paths or machine usernames.
import manifest from '../../package.json' with { type: 'json' }
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const [regular, special, program, recovery, offline] = process.argv.slice(2)
assert(recovery, 'Supply the normal/ignored cargo test --lib logs, program and recovery binary')
assert(offline===undefined || offline==='--offline','Expected optional --offline build mode')
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const raw = await readFile(special,'utf8')
function suite(text) {
  const values = [...text.matchAll(/^test result: ok\. (\d+) passed; 0 failed; (\d+) ignored; 0 measured; (\d+) filtered out; finished in ([\d.]+)s/gm)]
  assert.equal(values.length,1)
  const [,passed,ignored,filtered,seconds] = values[0]
  return {passed:+passed,ignored:+ignored,filtered:+filtered,seconds:+seconds}
}
const testOutput = await readFile(regular,'utf8')
const main = suite(testOutput)
main.tests = [...testOutput.matchAll(/^test ([\w:]+) \.\.\. ok\s*$/gm)].map(m=>m[1]).sort()
assert.equal(main.tests.length,main.passed)
assert.equal(new Set(main.tests).size,main.passed)
const ignored = suite(raw)
assert(main.passed>=188 && main.ignored===5 && !main.filtered)
assert(ignored.passed===main.ignored && ignored.filtered===main.passed && !ignored.ignored)
const data = name => [...raw.matchAll(new RegExp('LEGERE_'+name+' (\\{.*\\})','g'))].map(m=>JSON.parse(m[1]))
const index = data('INDEX').sort((a,b)=>a.pages-b.pages)
const imports = data('IMPORT_BENCH').sort((a,b)=>a.books_a-b.books_a)
const catalog = data('CATALOG_BENCH')
assert.deepEqual(index.map(r=>r.pages),[1200,12000])
assert.deepEqual(imports.map(r=>r.books_a),[201,2001])
assert.equal(catalog.length,1)
assert.equal(catalog[0].books,100000)
const [,pages,withText,chars] = raw.match(/real pdf: pages=(\d+) with_text=(\d+) total_chars=(\d+)/)
assert(+pages===1200 && pages===withText && +chars>0)
const result = { version:manifest.version, platform:process.platform, arch:process.arch,
  build:'release --locked'+(offline?' --offline':'')+' --features custom-protocol',
  programSha256:await digest(program),restoreSha256:await digest(recovery),
  main,ignored,realPdf:{pages:+pages,withText:+withText,chars:+chars},index,imports,catalog:catalog[0] }
const record = JSON.stringify(result,null,2)
assert.doesNotMatch(record,/[a-z]:[\\/]|\/home\/|\/Users\//i)
console.log(record)
