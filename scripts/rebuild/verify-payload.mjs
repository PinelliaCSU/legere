// Tauri substitutes a single bundle-type marker while packaging each target,
// then puts the original standalone executable back. Compare every byte.
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const [standalone, payload, kind] = process.argv.slice(2)
assert(['MSI','NSS'].includes(kind))
const expected = await readFile(standalone)
const actual = await readFile(payload)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const marker = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK')
const index = expected.indexOf(marker)
assert(index >= 0 && expected.lastIndexOf(marker) === index, 'Expected a unique Tauri bundle marker')
assert.equal(expected.length, actual.length)
const standaloneSha256 = sha(expected)
const offset = index + marker.length - 3
assert.equal(actual.toString('ascii',offset,offset+3), kind)
expected.write(kind,offset,3,'ascii')
assert(expected.equals(actual), 'A byte outside the bundle marker changed')
console.log(JSON.stringify({ kind, offset, standaloneSha256, payloadSha256:sha(actual), checkedBytes:actual.length }))
