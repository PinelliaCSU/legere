// Windows release experiments only. Never edits the working source tree or
// invokes an app. Use desktop-compare with --tuning on the resulting pairs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile, copyFile, realpath } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = await realpath(fileURLToPath(new URL('../../', import.meta.url)))
const temp = join(root,'.tmp','rebuild')
const args = process.argv.slice(2)
const scan = args.includes('--scan')
const commit = scan ? '413a64fe6f24c099ea0591f301fbfc84617c2f1f' : 'f094f0ef190482f77973cf6935f91f5d4b14e57b'
const dry = args.includes('--dry')
const cases = args.filter(a=>a!=='--dry' && a!=='--scan')
const variants = scan ? ['A','M'] : ['A','B','D','BD','F','FD','L','G','BG','FG','FDG',
  'BH','BJ','BJD','BJG','BJDG','BHG','BHJ','BHJDG','BGK','FGK']
assert(cases.length && cases.every(c=>variants.includes(c)), 'Unknown isolated candidate')
await mkdir(temp,{recursive:true})
assert.equal(await realpath(temp),resolve(temp))
const folder = await mkdtemp(join(temp,scan?'scan-':'turns-'))
const src = join(folder,'app')
const archive = join(folder,'source.tar')
const run = (file,...args) => execFileSync(file,args,{cwd:root,windowsHide:true,stdio:'inherit'})
run('git','archive','--format=tar','--output',archive,commit)
await mkdir(src)
run('tar','-xf',archive,'-C',src)
const viewport = join(src,'src/reader/viewport.ts')
const scheduler = join(src,'src/render/scheduler.ts')
const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const summary = { commit, variants:{} }
const name = relative(root,src).replaceAll('\\','/')
const adapter = join(src,'src/pdf-engine/index.ts')
const engine = join(src,'src/pdf-engine/engine.ts')
const transport = join(src,'src/pdf-engine/range-source.ts')
const paths = {viewport,scheduler,adapter,engine,transport}
const sources = await Promise.all(Object.values(paths).map(async file=>[file,await readFile(file)]))
for (const id of cases) {
  for(const [file,bytes] of sources) await writeFile(file,bytes)
  for (const key of id) {
    if (key==='A') continue
    const patch = await readFile(new URL('./browser/trials/'+(key==='F'?'B':key)+'.patch',import.meta.url),'utf8')
    // J inserts three lines before the text queue. D's zero-context
    // insertion needs its own offset when it follows that change.
    let input = key==='F' ? patch.replace('this.burst ? 4 : 1','this.burst ? 7 : 1') : patch
    if (key==='D' && id.includes('J')) input = input.replace('@@ -213,0 +214,6 @@','@@ -216,0 +217,6 @@')
    execFileSync('git',['apply','--no-index','--unidiff-zero','--directory='+name,'-'],
      {cwd:root,input,windowsHide:true})
  }
  const record = {}
  const schedulerText = (await readFile(scheduler,'utf8')).replaceAll('\r\n','\n')
  if (id.includes('D')) assert(schedulerText.includes('}, request);\n    if (!request?.layer'))
  if (id.includes('J')) assert(schedulerText.includes('const holdExact = this.deferPreviewExact()'))
  if (id.includes('M')) assert(schedulerText.includes('this.resumeEdges = true;'))
  for (const [key,file] of Object.entries(paths)) record[key]=await sha(file)
  if (!dry) {
    const target = join(temp,'d3-target')
    await mkdir(target,{recursive:true})
    assert.equal(await realpath(target),resolve(target))
    run(process.execPath,join(root,'node_modules/vite/bin/vite.js'),'build',name,'--config',name+'/vite.config.ts')
    run('cargo','build','--manifest-path',name+'/src-tauri/Cargo.toml','--target-dir',target,
      '--release','--locked','--offline','--features','custom-protocol')
    const exe = join(folder,id+'.exe')
    await copyFile(join(target,'release/legere.exe'),exe)
    record.exe = await sha(exe)
  }
  summary.variants[id]=record
  await writeFile(join(folder,'variants.json'),JSON.stringify(summary,null,2)+'\n')
}
console.log(relative(root,folder),summary)
