// Exercise the actual scan, queue, database, paginated UI and PDF engine.
// This helper only accepts the new disposable root created by desktop.mjs.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export async function runCatalog({ invoke,pause,evaluate,wait,root,books }) {
  const base = await realpath(root)
  assert.equal(dirname(base),await realpath(tmpdir()))
  assert(/^legere-desktop-[A-Za-z0-9]{6}$/.test(basename(base)) && [201,2001].includes(books))
  const dir = join(base,'catalog')
  const script = fileURLToPath(new URL('make-fixtures.py',import.meta.url))
  await promisify(execFile)('python',[script,'--out',dir,'--books',String(books)],{ windowsHide:true,timeout:90000 })
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  const files = JSON.parse(await readFile(join(dir,'manifest.json'),'utf8')).files.filter(f=>f.path.startsWith('library-'))
  const total = books + 3
  assert.equal(files.length,total)
  const allFiles = async () => {
    const hashes = []
    for (const file of files) {
      assert(/^library-[ab]\/shelf-\d+\/book-\d{4}\.pdf$/.test(file.path))
      const hash = digest(await readFile(join(dir,file.path)))
      assert.equal(hash,file.sha256)
      hashes.push(hash)
    }
    return digest(hashes.join(''))
  }
  const report = { corpusSha256:await allFiles() }
  const add = async sub => {
    const path = join(dir,sub)
    const lib = await invoke('library_root_add',{path})
    assert.equal(await realpath(lib.path),await realpath(path))
    await invoke('library_scan_now',{rootId:lib.id})
    return lib.id
  }
  const start = performance.now()
  const first = await add('library-a'), second = await add('library-b')
  assert.notEqual(first,second)
  report.scanMs = Math.round(performance.now()-start)
  const status = () => invoke('index_status')
  report.queued = (await status()).queued
  assert.equal(report.queued,total)
  await invoke('library_scan_now',{rootId:first})
  assert.equal((await status()).queued,total,'Repeated scan queued unchanged books')
  const list = offset=>invoke('document_list',{query:{sort:'name',order:'asc',offset,limit:100}})
  const tail = await list(total-4)
  assert.equal(tail.items.length,4)
  const last = tail.items.at(-1)
  assert.equal(last.libraryRootId,first)
  const number = String(books).padStart(4,'0')
  assert.equal(last.fileName,'book-'+number+'.pdf')
  const resumed = performance.now()
  await pause(false)
  await wait('all books published',async()=>{
    const state = await status()
    assert.equal(state.documentsFailed,0)
    return !state.running && !state.queued && state.documentsIndexed===total
  },180000)
  report.publishedMs = Math.round(performance.now()-resumed)
  const count = query=>invoke('search_global_count',{params:{
    query, mode:'phrase',hitsPerDocument:3,documentOffset:0,documentLimit:20,
  }})
  report.before = await count('COMMONMARK')
  assert.deepEqual(report.before,{documents:total,pages:total})
  const view = async (label,expr) => wait(label,()=>evaluate(expr)).catch(async error => {
    console.error(label,await evaluate(`({
      books:document.querySelectorAll('.lg-doc-list button').length,
      slots:document.querySelectorAll('[data-page]').length,
      text:document.querySelectorAll('.lg-text-layer span').length,
      marks:document.querySelectorAll('.lg-bookmark-go').length,
      results:document.querySelectorAll('.lg-search-results > li').length,
      modal:document.querySelector('.lg-overlay')?.getAttribute('aria-label'),
      focused:document.activeElement?.className,
      roots:document.querySelectorAll('.lg-root-list li').length,
    })`))
    throw error
  })
  const library = async (returning = false) => {
    await evaluate('[...document.querySelectorAll(".lg-nav button")].find(x=>x.textContent.trim()==="文献库").click()')
    if (returning) {
      await view('last page preserved across the trip home',
        'document.querySelectorAll(".lg-doc-list button").length===4 && !!document.querySelector(\'nav[aria-label="文献分页"] [aria-label="首页"]:enabled\')')
      report.pagePreserved = true
      await click('nav[aria-label="文献分页"] [aria-label="首页"]')
    }
    await view('first 100 real books','document.querySelectorAll(".lg-doc-list button").length===100')
  }
  const click = selector=>evaluate('document.querySelector('+JSON.stringify(selector)+').click()')
  const key = (name,ctrlKey=false)=>evaluate('window.dispatchEvent(new KeyboardEvent("keydown",'+
    JSON.stringify({key:name,ctrlKey,cancelable:true,bubbles:true})+'))')
  const page = '[data-page="1"]'
  const text = 'LIBA'+number
  const read = () => view('actual final page text and bitmap',
    '!!document.querySelector(\''+page+' canvas\') && document.querySelector(\''+page+' .lg-text-layer\')?.textContent.includes("'+text+'")')
  await library()
  report.firstVisible = await evaluate('document.querySelectorAll(".lg-doc-list button").length')
  report.sameNames = await evaluate(`[...document.querySelectorAll('.lg-doc-list button')].
    filter(b=>b.title.includes('book-0001.pdf')).map(b=>b.title.includes('library-a')?'A':b.title.includes('library-b')?'B':'?').sort()`)
  assert.deepEqual(report.sameNames,['A','B'])
  await click('nav[aria-label="文献分页"] [aria-label="末页"]')
  await view('partial catalog page','document.querySelectorAll(".lg-doc-list button").length===4')
  await click('.lg-doc-list [data-document-id="'+last.id+'"]')
  await read()
  report.openedFromLastPage = true
  await key('+',true)
  await key('b')
  await view('bookmark drawer','!!document.querySelector(\'[aria-label="书签"] .lg-btn-primary\')')
  await click('[aria-label="书签"] .lg-btn-primary')
  const marks = ()=>invoke('bookmark_list',{documentId:last.id})
  await wait('persisted bookmark',async()=>(await marks())[0]?.pageNo===1)
  await key('Escape')
  await click('.lg-reader-back')
  await view('close reader','!document.querySelector(".lg-reader")')
  const saved = await wait('saved progress',async()=>await invoke('progress_get',{documentId:last.id}))
  report.page = saved.pageNo
  report.zoom = saved.zoom
  assert.equal(saved.pageNo,1)
  const search = async (query,expected) => {
    await key('k',true)
    await view('global search','!!document.querySelector(".lg-query input")')
    await evaluate(`(()=>{
      const field=document.querySelector('.lg-query input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(query)})
      field.dispatchEvent(new Event('input',{bubbles:true}))
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
    })()`)
    await view('real global results','document.querySelector(".lg-query-status")?.textContent.includes("共 '+expected+' 本")')
  }
  await search('COMMONMARK',total)
  await click('nav[aria-label="检索分页"] [aria-label="末页"]')
  await view('partial global page','document.querySelectorAll(".lg-search-results > li").length===4')
  report.lastSearchPage = 4
  await key('Escape')
  await search(text,1)
  await click('.lg-search-results [data-document-id="'+last.id+'"] button')
  await read()
  report.openedFromSearch = true
  assert.equal((await marks()).length,1)
  await click('.lg-reader-back')
  await view('close search result','!document.querySelector(".lg-reader")')
  await library(true)
  // Verify both the selected root and the actual confirmation dialog before
  // exercising removal. Only the generated catalog can be open in this run.
  await evaluate(`[...document.querySelectorAll('.lg-root-list li')].find(row=>
    row.querySelector('.lg-root-name').textContent==='library-a').querySelector('.lg-root-actions button:last-child').click()`)
  await view('confirm only library-a',`document.querySelector('.lg-overlay[aria-label="移除文献库"] .lg-dialog-sub')?.textContent.endsWith('/library-a')`)
  await click('.lg-overlay .lg-btn-primary')
  await view('remaining root','document.querySelectorAll(".lg-root-list li").length===1 && document.querySelectorAll(".lg-doc-list button").length===3')
  assert.deepEqual((await invoke('library_root_list')).map(r=>r.id),[second])
  report.remaining = await count('COMMONMARK')
  assert.deepEqual(report.remaining,{documents:3,pages:3})
  await search('COMMONMARK',3)
  assert.equal(await evaluate('document.querySelectorAll(".lg-search-results > li").length'),3)
  assert.equal(await allFiles(),report.corpusSha256,'Removing a root altered source files')
  report.filesUnchanged = total
  return report
}
