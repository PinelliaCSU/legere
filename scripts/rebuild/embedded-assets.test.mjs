// A matching version string cannot prove that an installer embeds this build.
// Exercise the same verifier with a tiny synthetic dist tree, without an app.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { webcrypto } from 'node:crypto'
import { verifyEmbeddedAssets } from './embedded-assets.mjs'

test('release asset identity includes runtime PDF resources and rejects stale bytes', async t=>{
  const root = await mkdtemp(join(tmpdir(),'legere-assets-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const app = 'assets/index-test.js', style = 'assets/index-test.css'
  const worker = 'assets/pdf.worker.min-test.mjs'
  const cmap = 'pdfjs/cmaps/UniGB-UCS2-H.bcmap'
  const files = new Map()
  for (const path of [app,style,worker,cmap,'pdfjs/iccs/one.icc','pdfjs/standard_fonts/a.ttf','pdfjs/wasm/a.wasm']) {
    const content = Buffer.from([0,255,files.size+31])
    await mkdir(dirname(join(root,path)), {recursive:true})
    await writeFile(join(root,path),content)
    files.set(path,content)
  }
  await writeFile(join(root,'index.html'),
    '<script type="module" src="/'+app+'"></script><link rel="stylesheet" href="/'+style+'">')
  const location = {origin:'http://tauri.localhost'}
  let script = app
  const document = {querySelectorAll:()=>[
    {src:location.origin+'/'+script},{href:location.origin+'/'+style},
  ]}
  const fetch = async (url,options)=>{
    assert.equal(options.redirect,'error')
    assert.equal(options.mode,'same-origin')
    assert.equal(options.cache,'no-store')
    const content = files.get(url.slice(1))
    assert(content)
    return { status:200, arrayBuffer:async()=>Uint8Array.from(content).buffer }
  }
  const evaluate = async expression=>{
    const result = await runInNewContext(expression,{URL,location,document,fetch,crypto:webcrypto})
    return structuredClone(result)
  }
  const release = await verifyEmbeddedAssets(evaluate,root)
  assert.equal(release.count,7)
  assert.equal(release.bytes,21)
  assert.equal(release.worker,worker)
  assert.match(release.manifestSha256,/^[a-f0-9]{64}$/)
  script = 'assets/index-old.js'
  await assert.rejects(verifyEmbeddedAssets(evaluate,root),/Stale or unexpected/)
  script = app
  for (const name of [app,style,cmap,worker]) {
    const original = files.get(name)
    files.set(name,Buffer.from([1,255,original[2]]))
    await assert.rejects(verifyEmbeddedAssets(evaluate,root),/Mismatched embedded resource/)
    files.set(name,original)
  }
  location.origin = 'https://example.invalid'
  await assert.rejects(verifyEmbeddedAssets(evaluate,root),/Expected Tauri release assets/)
  await writeFile(join(root,'assets/index-test.js.map'),JSON.stringify({sources:['/home/synthetic/code.ts']}))
  await assert.rejects(verifyEmbeddedAssets(evaluate,root),/Personal path in source map/)
})
