// The config file, project root and public directory may be registered
// independently. A 'ready' event from the watcher can precede the recursive
// scans. Require all expected inputs and stable file and OS resource counts.
import { relative } from 'node:path'

export function watchSample(root, watched, expected) {
  const missing = new Set(expected)
  const counts = { watchedFolders:0,watchedEntries:0,sources:0,scratch:0,rustTarget:0,public:0 }
  for (const [folder,entries] of Object.entries(watched)) {
    const rel = relative(root,folder).replaceAll('\\','/')+'/'
    if (rel.startsWith('../')) continue
    counts.watchedFolders++
    counts.watchedEntries += entries.length
    if (rel.startsWith('.tmp/')) counts.scratch += entries.length
    if (rel.startsWith('src-tauri/target/')) counts.rustTarget += entries.length
    if (rel.startsWith('src/') || rel.startsWith('public/')) {
      counts[rel.startsWith('src/')?'sources':'public'] += entries.length
      for (const entry of entries) missing.delete(rel+entry)
    }
  }
  return { ...counts, missing:missing.size }
}

export function stableWatch(quietMs) {
  let last, since
  return (ms, sample) => {
    const { watchers,watchedFolders,watchedEntries,sources,public:assets,missing } = sample
    const key = [watchers,watchedFolders,watchedEntries,sources,assets,missing].join(',')
    if (key !== last) {
      last = key
      since = ms
    }
    return watchers>0 && sources>0 && assets>0 && !missing && ms-since>=quietMs
  }
}
