// The release evidence belongs to the published v1.3 tree. Never check it
// out over the working tree or fetch it during an offline build.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const revision = '9278e0893d813bc1ff2bb1ab558c5161aa21842a'
const project = fileURLToPath(new URL('../../', import.meta.url))
let snapshot

export function v13Root(repository = project) {
  if (process.env.LEGERE_V13_ROOT) return resolve(process.env.LEGERE_V13_ROOT)
  if (snapshot) return snapshot
  const dir = mkdtempSync(join(tmpdir(), 'legere-v13-'))
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  const tar = join(dir, 'source.tar')
  const options = { cwd: repository, windowsHide: true, stdio: 'pipe',
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } }
  try {
    execFileSync('git', ['--no-replace-objects', 'archive', '--format=tar', '-o', tar, revision], options)
    execFileSync('tar', ['-xf', tar, '-C', dir], options)
  } catch (cause) {
    throw new Error('Use a clone containing v1.3 with Git and tar, or set LEGERE_V13_ROOT to the extracted v1.3 sources.', { cause })
  }
  snapshot = dir
  return dir
}

export function evidence(...parts) {
  return join(v13Root(), 'docs', 'rebuild', ...parts)
}

// Only copy the two original, checksum-verified inserts into package staging.
if (import.meta.main) {
  const directory = process.argv[2]
  if (!directory) throw new Error('Supply the package staging directory')
  for (const [name, expected] of [
    ['WINDOWS.txt', 'f0f7c05276d9e304e0a1f4934b9f11f3f065fd9dbe597fd40234901f1c8619cc'],
    ['index-rollback.md', '61ee02a3e43e297f1e2ee569569d0514751725bfa1f5d9f040af2984afeb549a'],
  ]) {
    const bytes = readFileSync(evidence(name))
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Unexpected v1.3 file: ' + name)
    writeFileSync(join(directory, name), bytes, { flag: 'wx' })
  }
}
