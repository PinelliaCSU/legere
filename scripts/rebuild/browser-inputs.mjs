// Same byte stream for a frozen test tree and the current checkout. Do not
// hash the result directory, compiler output, or the orchestration scripts.
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const folders = ['src', 'public', 'fixtures', 'src-tauri/icons']
const files = ['src-tauri/tauri.conf.json', 'tsconfig.json', 'package.json']
export const browserInputs = [...folders,...files]
const scripts = fileURLToPath(new URL('./browser/',import.meta.url))

export async function browserDigest(root, drivers = scripts) {
  const hash = createHash('sha256')
  const paths = [...files]
  for (const name of folders) {
    for (const entry of await readdir(join(root,name),{recursive:true,withFileTypes:true})) {
      if (entry.isFile()) paths.push(relative(root,join(entry.parentPath,entry.name)).replaceAll('\\','/'))
    }
  }
  const tools = (await readdir(drivers)).filter(name =>
    /\.(jsx|mjs)$/.test(name) && !['matrix.mjs','summary.mjs'].includes(name))
  for (const [dir,names] of [[root,paths],[drivers,tools]]) {
    for (const name of names.sort()) hash.update(name).update(await readFile(join(dir,name)))
  }
  return hash.digest('hex')
}

if (import.meta.main) console.log(await browserDigest(process.cwd()))
