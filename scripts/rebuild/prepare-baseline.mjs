// Restore a pristine control and an otherwise identical release subject with
// strict test-path checks. Neither checkout shares a database with the app.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = '61a5c147f0ed29c496c5cc5bc9ddb8763965c2a9'
const root = await realpath(fileURLToPath(new URL('../../', import.meta.url)))
const temp = join(root,'.tmp','rebuild')
await mkdir(temp,{recursive:true})
if (await realpath(temp) !== resolve(temp)) throw Error('Use a real local scratch directory')
const output = await mkdtemp(join(temp,'baseline-'))
const run = (cmd,...args) => execFileSync(cmd,args,{cwd:root,stdio:'inherit',windowsHide:true})
const archive = join(output,'base.tar')
run('git','archive','--format=tar','--output',archive,base)
for (const name of ['control','isolated']) {
  await mkdir(join(output,name))
  run('tar','-xf',archive,'-C',join(output,name))
}
const dest = join(output,'isolated')
const prefix = relative(root,dest).replaceAll('\\','/')
const patch = (await readFile(join(root,'scripts/rebuild/isolate-v12.patch'),'utf8')).replaceAll('\r\n','\n')
execFileSync('git',['apply','--unidiff-zero','--directory='+prefix,'-'],{cwd:root,input:patch,windowsHide:true})
const body = (await readFile(join(dest,'src-tauri/src/lib.rs'),'utf8')).replaceAll('\r\n','\n')
if (createHash('sha256').update(body).digest('hex') !== 'f172e3d220a29437e684d619bf98ffdc111bc77fe01066dc135bfb8c2b99e4dd') {
  throw Error('Unexpected baseline instrumentation. Do not start it.')
}
await copyFile(join(root,'src-tauri/src/isolation.rs'),join(dest,'src-tauri/src/isolation.rs'))
console.log(relative(root,output))
