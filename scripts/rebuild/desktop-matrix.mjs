// Run the release journeys serially. Never append a new trial to a partial
// ABBA run or publish measurements directly from a working test directory.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  run: { type:'string' },
  phase: { type:'string', default:'all' },
  baseline: { type:'string', default:'.tmp/rebuild/v12.exe' },
  subject: { type:'string', default:'src-tauri/target/release/legere.exe' },
  restore: { type:'string', default:'src-tauri/target/release/examples/restore_v12.exe' },
  samples: { type:'string', default:'.tmp/rebuild/desktop-large' },
  volume: { type:'string', default:'.tmp/rebuild/volume' },
} })
assert.equal(process.platform,'win32')
assert.match(values.run ?? '',/^[a-zA-Z0-9_-]+$/,'Use a fresh --run name')
assert(['all','compare','journeys','soak'].includes(values.phase))
const output = resolve('.tmp/rebuild/desktop-' + values.run)
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const inputs = async () => ({
  A:await digest(values.baseline), B:await digest(values.subject), restore:await digest(values.restore),
  samples:await digest(join(values.samples,'manifest.json')), volume:await digest(join(values.volume,'manifest.json')),
})
const before = await inputs()
assert.notEqual(before.A,before.B)
await mkdir(output)
const record = (name,data) => writeFile(join(output,name+'.json'),JSON.stringify(data,null,2)+'\n',{flag:'wx'})
await record('inputs',{...before,phase:values.phase,node:process.version})
const compared = {
  final:'indexing,idle,single,compact,long,raw', turns:'rapid,repeat,scroll',
  volume:'volume', trace:'scrollTrace', 'volume-index':'volumeIndex',
}
const journeys = {
  audit:['--audit','--uia','--verify-assets'],
  integration:['--indexing','--integration'],
  exercise:['--indexing','--exercise'],
  upgrade:['--upgrade','--baseline',values.baseline,'--restore',values.restore],
  'catalog-204':['--catalog','201'], 'catalog-2004':['--catalog','2001'],
  standby:['--standby'], plate:['--file','extra/plates-1200.pdf','--plate'],
  scan:['--file','extra/scan-35mp.pdf','--seams'], raw:['--file','extra/raw-35mp.pdf','--seams'],
  poster:['--file','reader/poster.pdf'], long:['--file','extra/background-12000.pdf'],
  deep:['--file','extra/background-12000.pdf','--deep','--observe'],
}
const soak = ['--mode','single','--soak','--cycles','60']
const retained = { 'natural-60':soak, 'retention-60':[...soak,'--retention'] }

async function execute(label,args) {
  const samples = label.startsWith('volume') || label==='plate' ? values.volume : values.samples
  const file = join(output,'windows-'+label+'.json')
  const compare = typeof args === 'string'
  const script = new URL(compare?'desktop-compare.mjs':'desktop.mjs',import.meta.url)
  const params = compare ?
    ['--baseline',values.baseline,'--subject',values.subject,'--rounds','2','--scenario',args] :
    ['--exe',values.subject,...args]
  const log = await open(join(output,label+'.log'),'wx')
  console.log('Starting',label)
  try {
    const child = spawn(process.execPath,[fileURLToPath(script),'--samples',samples,'--out',file,...params],
      {windowsHide:true,stdio:['ignore',log.fd,log.fd]})
    const [code,signal] = await once(child,'close')
    assert.equal(code,0,label+' failed, see '+label+'.log'+(signal?' ('+signal+')':''))
  } finally {
    await log.close()
  }
  const result = JSON.parse(await readFile(file,'utf8'))
  if (compare) {
    assert.deepEqual(result.releases,{A:before.A,B:before.B})
    const sequence = args.split(',').flatMap(name=>Array.from('ABBAABBA',v=>[name,v]))
    assert.deepEqual(result.measurements.map(m=>[m.scenario,m.variant]),sequence)
  } else {
    assert.deepEqual(result.programs,label==='upgrade' ? [before.A,before.B] : [before.B])
    if (Object.hasOwn(retained,label)) assert.equal(result.soak.runs.length,60)
  }
  for (const row of compare?result.measurements:[result]) {
    assert(row.isolated && row.shutdowns.length && row.shutdowns.every(s=>s.withinLimit && s.code===0))
    if (compare && row.variant==='B') assert(row.pass)
  }
  console.log('Verified',label)
}

for (const [phase,tests] of Object.entries({compare:compared,journeys,soak:retained})) {
  if (values.phase!=='all' && values.phase!==phase) continue
  for (const [label,args] of Object.entries(tests)) await execute(label,args)
  assert.deepEqual(await inputs(),before,'Release input changed')
  await record(phase+'-complete',Object.keys(tests))
}
console.log('Verified release reports in',output)
