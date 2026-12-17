import test from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { stableWatch, watchSample } from './watch-sample.mjs'

const root = resolve('sample-project')
const inputs = ['src/main.ts','src/lib','src/lib/render.ts','public/logo.png']
const folders = {
  [root]: ['src','public','.tmp','src-tauri'],
  [join(root,'src')]: ['main.ts','lib'],
  [join(root,'src/lib')]: ['render.ts'],
  [join(root,'public')]: ['logo.png'],
  [join(root,'.tmp/cache')]: ['scratch.tmp'],
  [join(root,'src-tauri/target/release')]: ['a','b'],
  [join(root,'../unrelated')]: ['outside'],
}

test('counts the intended tree and requires the actual paths, including nested inputs',()=>{
  const complete = watchSample(root,folders,inputs)
  assert.deepEqual(complete,{watchedFolders:6,watchedEntries:11,sources:3,public:1,scratch:1,rustTarget:2,missing:0})
  const other = watchSample(root,{...folders,
    [join(root,'src/lib')]: ['different.ts'],
    [join(root,'public')]: ['other.png'],
  },inputs)
  assert.deepEqual(other,{...complete,missing:2})
})

test('an early ready event with a partial tree never suffices',()=>{
  const stable = stableWatch(2000)
  const partial = {watchers:2,...watchSample(root,{[root]:['src','public']},inputs)}
  assert.equal(stable(0,partial),false)
  assert.equal(stable(5000,partial),false)
  const complete = {watchers:12,...watchSample(root,folders,inputs)}
  assert.equal(stable(5100,complete),false)
  assert.equal(stable(7099,complete),false)
  assert.equal(stable(7100,complete),true)
})

test('changes to either watcher resources or entries restart the quiet interval',()=>{
  const stable = stableWatch(2000)
  const sample = {watchers:12,...watchSample(root,folders,inputs)}
  assert.equal(stable(0,sample),false)
  assert.equal(stable(2000,{...sample,watchers:13}),false)
  const extra = {...sample,watchers:13,watchedEntries:12}
  assert.equal(stable(4000,extra),false)
  assert.equal(stable(6000,extra),true)
  assert.equal(stable(9000,{...extra,watchers:0}),false)
})
