// Compare the production extractor in fresh Windows release test processes.
// Hashing the input here keeps the measurement process free of verifier buffers.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { evidence } from './v13-archive.mjs'
import { arch, cpus, platform } from 'node:os'
import { resolve } from 'node:path'

const [control,subject,directory,output]=process.argv.slice(2)
assert(output,'Usage: node scripts/rebuild/index-volume.mjs before.exe after.exe fixtures-dir new-report.json')
assert.equal(platform(),'win32')
const inputs=JSON.parse(await readFile(evidence('results','windows-samples.json'),'utf8'))
const test=new URL('../../src-tauri/tests/index_volume.rs',import.meta.url)
async function sha(file) {
  const hash=createHash('sha256')
  for await (const part of createReadStream(file)) hash.update(part)
  return hash.digest('hex')
}
const bins={A:resolve(control),B:resolve(subject)}
const releases={A:await sha(bins.A),B:await sha(bins.B)}
assert.notEqual(releases.A,releases.B)
const report={platform:platform(),arch:arch(),cpu:cpus()[0].model,testSha256:await sha(test),releases,cases:[]}
function clock() {
  const all=cpus().map(c=>c.times)
  return {idle:all.reduce((s,t)=>s+t.idle,0),total:all.flatMap(t=>Object.values(t)).reduce((a,b)=>a+b,0)}
}
for(const [name,path] of Object.entries({plates:'extra/plates-1200.pdf',long:'extra/background-12000.pdf',
  raw:'extra/raw-35mp.pdf',mixed:'reader/mixed-1200.pdf'})) {
  const input=resolve(directory,path)
  const expected=inputs.files.find(r=>r.path===path)
  assert.equal(await sha(input),expected.sha256)
  const runs=[]
  for(const variant of 'ABBAABBA') {
    const before=clock()
    const startUtc=new Date().toISOString()
    const run=spawnSync(bins[variant],['index_volume','--exact','--ignored','--nocapture','--test-threads=1'],{
      windowsHide:true,encoding:'utf8',timeout:120000,env:{...process.env,LEGERE_VOLUME_FIXTURES:resolve(directory),
        LEGERE_VOLUME_CASE:name}
    })
    const after=clock()
    if (run.error) throw run.error
    assert.equal(run.status,0,run.stderr)
    assert.match(run.stdout,/test result: ok\. 1 passed; 0 failed/)
    const result=JSON.parse(run.stdout.match(/LEGERE_VOLUME (\{[^\r\n]+\})/)[1])
    assert.equal(result.case,name)
    assert.equal(result.fileBytes,expected.bytes)
    assert.equal(result.pages,expected.pages)
    assert.equal(result.nonempty,name==='raw'?0:expected.pages)
    for(const key of ['textSha256','metaSha256','chars','textBytes']) {
      if(runs.length) assert.equal(result[key],runs[0][key],name+' '+key)
    }
    assert(result.elapsedUs>=result.lastPageUs && result.lastPageUs>=result.openUs && result.openUs>0)
    const busyPercent=Math.round(1000*(1-(after.idle-before.idle)/(after.total-before.total)))/10
    runs.push({variant,startUtc,busyPercent,...result})
    console.log(name,variant,result.elapsedUs/1000,'ms',result.memory.returned.peakWorkingSetBytes/1048576,'MiB')
  }
  assert.equal(await sha(input),expected.sha256)
  report.cases.push({name,path,sha256:expected.sha256,runs})
}
for(const letter of 'AB') assert.equal(await sha(bins[letter]),releases[letter])
assert.equal(await sha(test),report.testSha256)
await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'})
