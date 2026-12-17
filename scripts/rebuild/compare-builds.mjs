// Compare the packaged binaries against an independent MSVC release build.
// Only publish sizes, digests and counts. Never run any of the inputs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const [pkg, release] = process.argv.slice(2)
assert(pkg && release, 'node scripts/rebuild/compare-builds.mjs <extracted ZIP> <clean target/release>')
const digest = data => createHash('sha256').update(data).digest('hex')

function parse(bytes) {
  assert.equal(bytes.toString('ascii',0,2),'MZ')
  const header = bytes.readUInt32LE(60)
  assert.equal(bytes.readUInt32LE(header),0x4550)
  assert.equal(bytes.readUInt16LE(header+4),0x8664)
  const count = bytes.readUInt16LE(header+6)
  const table = header+24+bytes.readUInt16LE(header+20)
  const entries = new Map()
  let cursor = bytes.readUInt32LE(header+24+60)
  assert(cursor>=table+count*40 && cursor<=bytes.length)
  const headers = bytes.subarray(0,cursor)
  for (let i=0;i<count;i++) {
    const row = table+i*40
    const name = bytes.toString('ascii',row,row+8).split('\0')[0]
    const size = bytes.readUInt32LE(row+16)
    const start = bytes.readUInt32LE(row+20)
    assert(!entries.has(name) && /^\.[a-z0-9]+$/.test(name))
    // These two unsigned release builds have contiguous raw sections.
    assert.equal(start,cursor)
    cursor += size
    assert(cursor<=bytes.length)
    entries.set(name,bytes.subarray(start,cursor))
  }
  assert.equal(cursor,bytes.length)
  assert(entries.has('.text') && entries.has('.rdata'))
  return { headers, entries, stamp:bytes.readUInt32LE(header+8) }
}

function compare(left,right) {
  assert.equal(left.length,right.length)
  let differentBytes = 0
  if (!left.equals(right)) {
    for (let i=0;i<left.length;i++) if (left[i]!==right[i]) differentBytes++
  }
  return { bytes:left.length,differentBytes,packaged:digest(left),rebuilt:digest(right) }
}

const result = {}
for (const name of ['legere.exe','restore_v12.exe']) {
  const a = await readFile(join(pkg,name))
  const b = await readFile(join(release,name==='legere.exe'?'':'examples',name))
  const original = parse(a)
  const rebuilt = parse(b)
  assert.deepEqual([...original.entries.keys()],[...rebuilt.entries.keys()])
  const sections = {}
  for (const [key,data] of original.entries) sections[key] = compare(data,rebuilt.entries.get(key))
  result[name] = { whole:compare(a,b),headers:compare(original.headers,rebuilt.headers),
    timestamps:[original.stamp,rebuilt.stamp],sections }
}
console.log(JSON.stringify(result,null,2))
