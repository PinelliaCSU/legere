// Run the real programs extracted by package.ps1 in separate, synthetic roots.
// Do not start either installer or modify an installed copy of the application.
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { evidence } from './v13-archive.mjs'

const {version} = JSON.parse(await readFile('package.json','utf8'))
const { values } = parseArgs({ options:{
  package:{type:'string',default:'artifacts/Legere-v'+version+'-windows-x64'},
  payloads:{type:'string'}, samples:{type:'string',default:'.tmp/rebuild/desktop-large'},
  baseline:{type:'string',default:'.tmp/rebuild/v12.exe'},
  out:{type:'string',default:'.tmp/rebuild/windows-package.json'},
} })
assert(values.payloads,'Set --payloads to the MSI extraction directory printed by package.ps1')
const dir = resolve(values.package)
const standalone = join(dir,'legere.exe')
const restore = join(dir,'restore_v12.exe')
const program = file=>fileURLToPath(new URL(file,import.meta.url))
const run = promisify(execFile)
const execute = (file,args)=>run(process.execPath,[program(file),...args],
  {windowsHide:true,encoding:'utf8',maxBuffer:4*1024*1024})
async function digest(file) {
  const bytes = await readFile(file)
  return {bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
}
const archive = { name:basename(dir)+'.zip', ...await digest(dir+'.zip') }
assert.equal((await readFile(dir+'.zip.sha256','utf8')).trim(),archive.sha256+'  '+archive.name)
const manifest = (await readFile(join(dir,'SHA256SUMS.txt'),'ascii')).trim().split(/\r?\n/)
const names = ['legere.exe','restore_v12.exe','Legere_'+version+'_x64_en-US.msi',
  'Legere_'+version+'_x64-setup.exe','index-rollback.md','WINDOWS.txt']
assert.deepEqual((await readdir(dir)).sort(),[...names,'SHA256SUMS.txt'].sort())
assert.equal(manifest.length,names.length)
const files = {}
for (const name of names) {
  files[name] = await digest(join(dir,name))
  assert(manifest.includes(files[name].sha256+'  '+name))
}
assert.deepEqual(files['index-rollback.md'],await digest(evidence('index-rollback.md')))
assert.equal(await readFile(join(dir,'WINDOWS.txt'),'utf8'),
  (await readFile(program('WINDOWS.txt'),'utf8')).replaceAll('\r\n','\n'))
// Recheck every archived byte, extract the installers from this exact release,
// and compare their executables with --payloads before launching any program.
await run('pwsh',['-NoProfile','-NonInteractive','-File',program('package.ps1'),'-VerifyOnly',
  '-PackageDirectory',dir,'-PayloadDirectory',resolve(values.payloads)],{windowsHide:true})
const executables = {msi:join(values.payloads,'legere.exe'),nsis:join(values.payloads,'nsis/legere.exe')}
const payloads = {}
for (const [type,exe] of Object.entries(executables)) {
  const {stdout} = await execute('verify-payload.mjs',[standalone,exe,type==='msi'?'MSI':'NSS'])
  payloads[type] = JSON.parse(stdout)
}
await mkdir('.tmp/rebuild',{recursive:true})
const scratch = await mkdtemp('.tmp/rebuild/package-tests-')
const tests = {}
const baseline = (await digest(values.baseline)).sha256
async function check(name,exe,...args) {
  const file = join(scratch,name+'.json')
  console.log('Isolated verification',name)
  await execute('desktop.mjs',['--samples',values.samples,'--exe',exe,'--out',file,...args])
  const result = JSON.parse(await readFile(file,'utf8'))
  assert(result.isolated && result.shutdowns.length && result.shutdowns.every(s=>s.withinLimit && s.code===0))
  const programs = [(await digest(exe)).sha256]
  if (args.includes('--upgrade')) programs.unshift(baseline)
  assert.deepEqual(result.programs,programs)
  const { audit,journey,savedPage,restarted,reloaded,yields,indexed,backgroundHits,exercise,home,
    originalBackupUnchanged,before,afterUpgrade,afterRollback,indexAfterZoom,indexAfterClose,
    version,hash,isolated,shutdowns } = result
  tests[name] = { version,hash,programs,isolated,shutdowns,assets:result.assets,audit,journey,savedPage,restarted,reloaded,yields,
    indexed,backgroundHits,exercise,home,originalBackupUnchanged,before,afterUpgrade,afterRollback,
    indexAfterZoom,indexAfterClose }
}
for (const [type,exe] of Object.entries(executables)) {
  await check(type+'Audit',exe,'--audit','--verify-assets')
  await check(type+'Reading',exe,'--indexing','--integration')
}
assert(tests.msiAudit.assets?.count>0)
assert.deepEqual(tests.msiAudit.assets,tests.nsisAudit.assets)
await check('standaloneIndex',standalone,'--exercise','--indexing')
await check('roundTrip',standalone,'--upgrade','--baseline',values.baseline,'--restore',restore)
await writeFile(values.out, JSON.stringify({version,archive,files,payloads,baseline,tests},null,2)+'\n',{flag:'wx'})
console.log('All six package journeys passed.',archive.sha256)
