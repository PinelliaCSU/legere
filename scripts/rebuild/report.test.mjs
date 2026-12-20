// Exercise the shipping, fully offline report at narrow and wide widths.
// One private Chrome profile, no network and no default browser or application data.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir,mkdtemp,readFile,realpath,rm,writeFile } from 'node:fs/promises'
import { dirname,join,resolve } from 'node:path'
import { fileURLToPath,pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { reportPage } from './report.mjs'
import { evidence } from './v13-archive.mjs'

const chrome = [process.env.CHROME_BIN,'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium','/usr/bin/google-chrome','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .find(p=>p && existsSync(p))
assert(chrome,'Supply CHROME_BIN')
const root = await realpath(fileURLToPath(new URL('../../',import.meta.url)))
const base = join(root,'.tmp','rebuild')
await mkdir(base,{recursive:true})
assert.equal(await realpath(base),resolve(base))
const folder = await mkdtemp(join(base,'report-'))
const page = evidence('performance.html')
const body = await readFile(page,'utf8')
assert.equal(body,await reportPage(),'Report is stale')
const path = join(folder,'test.html')

function exercise() {
  const done = document.querySelector('output')
  const frame = document.querySelector('iframe')
  try {
    const win = frame.contentWindow
    const doc = frame.contentDocument
    const el = id=>doc.getElementById(id)
    const change = (id,value)=>{
      const e=el(id)
      if(id==='cycle') e.value=value
      else e.selectedIndex=value
      e.dispatchEvent(new win.Event(id==='cycle'?'input':'change'))
    }
    const check=(test,message)=>{ if(!test) throw Error(message) }
    const checkWidth = width=>{
      check(doc.documentElement.scrollWidth<=width,'horizontal overflow at '+width)
      check(!/undefined|NaN|Infinity/.test(doc.body.innerText),'invalid numeric value')
    }
    check(el('scenario').options.length===12,'missing scenarios')
    check(el('device').textContent.includes('96 个独立进程'),'missing measurements')
    let actions = 0
    for (const width of [320,390,736,1024,1280]) {
      frame.style.width=width+'px'
      el('compare').click()
      check(win.innerWidth===width,'wrong width')
      for(let i=0;i<el('scenario').options.length;i++){
        change('scenario',i)
        const buttons=el('measures').querySelectorAll('button')
        check(buttons.length>=5,'missing measurements')
        for (const b of buttons) {
          b.click()
          check(el('runs').rows.length===8,'missing ABBA rows')
          check(el('title').textContent.startsWith(b.firstChild.firstChild.textContent),'title')
          check(el('measures').querySelectorAll('[aria-pressed=true]').length===1,'selection')
          actions++
        }
        checkWidth(width)
      }
      el('soak').click()
      check(!el('memory').hidden && el('desktop').hidden,'switch')
      for(let i=0;i<3;i++){
        change('group',i)
        for(let j=0;j<3;j++){
          change('kind',j)
          for(const cycle of [1,30,60]){
            change('cycle',cycle)
            check(el('cycleLabel').textContent.includes('第 '+cycle+' 轮'),'cycle')
            const points=el('trend').querySelector('path').getAttribute('d')
            check(points.split('L').length===60 && !/NaN/.test(points),'series')
            actions++
          }
        }
        checkWidth(width)
      }
    }
    done.textContent='PASS '+actions
  } catch(e) {
    done.textContent='FAIL '+e.message
  }
}
const html = '<!doctype html><meta charset="utf-8"><output>Pending</output>'+
  '<iframe style="height:4500px;border:none"></iframe><script>'+
  'const frame=document.querySelector("iframe");frame.onload='+exercise.toString()+';'+
  'frame.srcdoc='+JSON.stringify(body).replaceAll('<','\\u003c')+';</script>'
await writeFile(path,html,{flag:'wx'})
const profile = join(folder,'profile')
const flags = ['--headless','--user-data-dir='+profile,'--no-first-run','--no-default-browser-check',
  '--disable-extensions','--disable-background-networking','--disable-sync']
const run = args=>promisify(execFile)(chrome,flags.concat(args),{windowsHide:true,timeout:60000,maxBuffer:4*1024**2})
try {
  const {stdout}=await run(['--dump-dom',pathToFileURL(path).href])
  const result=stdout.match(/<output>([^<]*)<\/output>/)?.[1]
  console.log(result)
  assert.match(result,/^PASS [1-9][0-9]+$/)
  if(process.argv.includes('--preview')){
    const preview=join(folder,'report.png')
    await run(['--window-size=1280,1220','--screenshot='+preview,pathToFileURL(page).href])
    console.log(preview)
  }
} finally {
  assert.equal(dirname(folder),base)
  if(existsSync(profile)){
    assert.equal(await realpath(profile),profile)
    await rm(profile,{recursive:true,force:true,maxRetries:4,retryDelay:300})
  }
}
