// Complement browser-inputs.mjs with the native build, migration and recovery
// sources. Only visit source directories. In particular, never walk target/,
// profiles, scratch trees or the user's library. Works in a source ZIP too.
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { v13Root } from './v13-archive.mjs'

const documents = ['WINDOWS.txt','index-rollback.md']
const files = [
  'rust-toolchain.toml','index.html','vite.config.ts','vitest.config.ts','pnpm-lock.yaml',
  'scripts/check-contracts.mjs','scripts/check-theme.mjs',
  'src-tauri/Cargo.lock','src-tauri/Cargo.toml','src-tauri/build.rs','src-tauri/tauri.conf.json',
  'src-tauri/assets/sample.pdf',
  ...documents.map(name=>'docs/rebuild/'+name),
  ...['clean-release.ps1','release-env.ps1','release-inputs.mjs','release-results.mjs',
    'index-restore.ps1','package.ps1','package-check.mjs','package_integrity.py',
    'verify-payload.mjs','extract-nsis.py','embedded-assets.mjs','embedded-assets.test.mjs',
    'check-open.mjs','observe-open.mjs','frame-trace.mjs','frame-trace.test.mjs',
    'watch-probe.mjs','watch-sample.mjs','watch-sample.test.mjs',
    'turn-validation.mjs','turn-validation.test.mjs','test_package_integrity.py','make-fixtures.py',
    'desktop.mjs','desktop-audit.mjs','desktop-catalog.mjs','desktop-compare.mjs','desktop-matrix.mjs','desktop-soak.mjs',
    'webview-deep.mjs','webview-exercise.js','webview-integration.js','webview-probe.js','webview-turns.js',
    'accessibility.ps1','close-window.ps1','working-set.ps1','turn-profile.js',
    'prepare-baseline.mjs','isolate-v12.patch'].map(name=>'scripts/rebuild/'+name),
]
const trees = ['src','examples','tests','migrations','capabilities','icons']
const binary = /\.(?:png|ico|icns|pdf)$/i
const sha = data => createHash('sha256').update(data).digest('hex')

export async function releaseInputs(root, archive = v13Root()) {
  const names = [...files]
  if (resolve(root) !== resolve(archive)) {
    names.push('scripts/rebuild/v13-archive.mjs')
    names[names.indexOf('docs/rebuild/WINDOWS.txt')] = 'scripts/rebuild/WINDOWS.txt'
  }
  const source = name => name.startsWith('docs/rebuild/') ? archive : root
  const checked = new Set()
  // Check each component before opening a child. Do not follow source links
  // or directory junctions to paths outside the extracted release tree.
  async function check(name, directory) {
    const parts = name.split('/')
    let relative = ''
    for (const part of parts) {
      relative = relative ? relative+'/'+part : part
      if (checked.has(relative)) continue
      const path = await lstat(join(source(name),relative))
      const folder = directory || relative!==name
      if (path.isSymbolicLink() || !(folder ? path.isDirectory() : path.isFile())) {
        throw Error('Expected a regular release input')
      }
      if (folder) checked.add(relative)
    }
  }
  async function collect(folder) {
    await check(folder,true)
    for (const entry of await readdir(join(root,folder),{withFileTypes:true})) {
      const name = folder+'/'+entry.name
      if (entry.isSymbolicLink()) throw Error('Unexpected release input link')
      if (entry.isDirectory()) await collect(name)
      else if (/\.(?:rs|sql|json|toml|xml|png|ico|icns)$/i.test(name)) names.push(name)
    }
  }
  for (const tree of trees) await collect('src-tauri/'+tree)
  const hash = createHash('sha256')
  const docs = {}
  for (const name of names.sort()) {
    await check(name,false)
    const raw = await readFile(join(source(name),name))
    // The Git archive has LF. A checkout may have CRLF. Binary files must
    // retain every byte, including incidental CRLF inside PDFs and icons.
    // Map bytes one-to-one so no decoder can silently replace invalid UTF-8.
    const data = binary.test(name) ? raw : Buffer.from(raw.toString('latin1').replaceAll('\r\n','\n'),'latin1')
    const digest = sha(data)
    hash.update(JSON.stringify([name,data.length,digest])+'\n')
    if (name.startsWith('docs/rebuild/') || name === 'scripts/rebuild/WINDOWS.txt') {
      docs[name.split('/').at(-1)] = {bytes:data.length,sha256:digest}
    }
  }
  return {sha256:hash.digest('hex'),count:names.length,documents:docs}
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await releaseInputs(process.cwd(), v13Root(process.argv[2]))))
  } catch (error) {
    console.error('Cannot read the expected release sources and recovery instructions:', error.message)
    process.exitCode = 1
  }
}
