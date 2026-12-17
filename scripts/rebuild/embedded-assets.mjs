// Only run on the verified, isolated test WebView, outside timed journeys.
// Check what Tauri actually serves. Binary equality alone cannot catch a
// stale Vite dist/ directory accidentally reused when compiling the executable.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')

// Passed to Runtime.evaluate. Arguments are paths from the local build only.
async function embedded(paths) {
  if (!/^https?:\/\/tauri\.localhost$/.test(location.origin)) throw Error('Expected Tauri release assets')
  if (!crypto.subtle) throw Error('SHA-256 unavailable on release origin')
  const entries = [...document.querySelectorAll('script[type=module][src],link[rel=stylesheet][href]')]
    .map(node=>new URL(node.src || node.href))
  if (entries.some(url=>url.origin!==location.origin)) throw Error('Non-local entry point')
  const files = []
  for (const path of paths) {
    const response = await fetch('/'+path, {cache:'no-store',mode:'same-origin',redirect:'error'})
    if (response.status!==200) throw Error('Embedded file unavailable: '+path)
    const data = await response.arrayBuffer()
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',data))
    files.push([path,data.byteLength,Array.from(digest,n=>n.toString(16).padStart(2,'0')).join('')])
  }
  return { entries:entries.map(u=>u.pathname.slice(1)).sort(), files }
}

export async function verifyEmbeddedAssets(evaluate, directory='dist') {
  const paths = []
  for (const folder of ['assets','pdfjs']) {
    for (const item of await readdir(join(directory,folder), { recursive:true,withFileTypes:true })) {
      assert(!item.isSymbolicLink(),'Unexpected link in build assets')
      if (!item.isFile()) continue
      const path = relative(directory,join(item.parentPath,item.name)).replaceAll('\\','/')
      assert.match(path,/^(assets|pdfjs)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][\w.-]*$/)
      if (path.endsWith('.map')) {
        const map = JSON.parse(await readFile(join(directory,path),'utf8'))
        assert(map.sources.every(source=>!/(?:[a-z]:[\\/]|\/Users\/|\/home\/)/i.test(source)),
          'Personal path in source map')
        continue // debug information is not loaded during normal reading
      }
      paths.push(path)
    }
  }
  paths.sort()
  const html = await readFile(join(directory,'index.html'),'utf8')
  const entries = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map(m=>m[1]).sort()
  assert(entries.some(p=>p.endsWith('.css')) && entries.some(p=>p.endsWith('.js')))
  for (const path of entries) assert(paths.includes(path))
  const groups = Object.fromEntries(['assets','pdfjs/cmaps','pdfjs/standard_fonts','pdfjs/iccs','pdfjs/wasm']
    .map(prefix=>[prefix,paths.filter(path=>path.startsWith(prefix+'/')).length]))
  assert(Object.values(groups).every(n=>n>0))
  const worker = paths.filter(p=>/^assets\/pdf\.worker.*\.mjs$/.test(p))
  assert.equal(worker.length,1)
  const {entries:actual,files} = await evaluate('('+embedded.toString()+')('+JSON.stringify(paths)+')')
  assert.deepEqual(actual,entries,'Stale or unexpected scripts or stylesheets')
  assert.equal(files.length,paths.length)
  let bytes = 0
  for (const [i,path] of paths.entries()) {
    const content = await readFile(join(directory,path))
    assert.deepEqual(files[i],[path,content.length,sha(content)],'Mismatched embedded resource: '+path)
    bytes += content.length
  }
  return {entries,worker:worker[0],groups,count:paths.length,bytes,manifestSha256:sha(JSON.stringify(files))}
}
