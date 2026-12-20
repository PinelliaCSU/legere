// Check the published evidence without a browser, a database or a network.
// Never use medians to discard individual quality or correctness failures.
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, relative, sep } from 'node:path'
import { evidence } from './v13-archive.mjs'
import { browserDigest, browserInputs } from './browser-inputs.mjs'
import { releaseInputs } from './release-inputs.mjs'
import { windowsTables } from './windows-tables.mjs'
import { retentionTables } from './retention-tables.mjs'
import { reportPage } from './report.mjs'
import { checkTurns, noIntermediate } from './turn-validation.mjs'

// The manifests and the inputs they describe must come from the same release.
const docs = pathToFileURL(evidence() + sep)
const raw = new URL('./results/',docs)
let files = 0
for (const dir of [docs,raw]) {
  for (const name of await readdir(dir)) {
    if (!/\.(txt|json)$/.test(name)) continue
    const body = await readFile(new URL(name,dir),'utf8')
    assert.doesNotMatch(body, /[A-Z]:[\\/]+(?:Users|Documents and Settings)[\\/]|DevToolsActivePort|webSocketDebuggerUrl|\/home\/[^/]+\//i, name)
    if (name.endsWith('.json')) JSON.parse(body)
    files++
  }
}
async function report(name) {
  return JSON.parse(await readFile(new URL(name+'.json',raw),'utf8'))
}
const kit = await report('kit-preflight')
assert.equal(kit.revision,'61a5c147f0ed29c496c5cc5bc9ddb8763965c2a9')
assert.deepEqual(kit.summary,{errors:0,skipped:0})
assert.equal(kit.tasks.referenceReplay.comparisons,19200)
assert.deepEqual(kit.tasks.referenceReplay.secondQueryReads,[1500,132])
for (const [key,count] of [['fts-default',50],['fts-dense',13]]) {
  assert.deepEqual(kit.tasks[key].documents,[count,200])
  assert.deepEqual(kit.tasks[key].rawRows,[5000,60])
}
const regressions = ['jump-input-ime-and-focus','unmeasured-jump-origin','text-layer-recovery',
  'range-live-changed','predict-burst-budget']
const red = await report('browser-revision-red')
assert.deepEqual(red.failures.map(f=>f.name),regressions)
function checkRevision(items, checks=true, prediction=true) {
  if (checks) {
    const jump = items.get(regressions[0])
    assert(jump.composingKeys===4 && !jump.exits && jump.page===73)
    const landing = items.get(regressions[1])
    assert(landing.scrollError<=1 && landing.landings.length===6)
    assert(landing.landings.every(x=>Math.abs(x.left)<=1 && Math.abs(x.topError)<=1))
    assert.equal(items.get(regressions[2]).readsAfterFourZooms,2)
    assert.equal(items.get(regressions[3]).reopened,2)
  }
  if (prediction) {
    const { measurements,renders } = items.get(regressions[4]).burst
    assert.deepEqual(measurements,[700,701,702,703,704,705,706])
    assert(renders.includes(705) && renders.every(n=>n<=705))
  }
}
const windowsChecks = await report('browser-checks')
const checks = await report('browser-checks-git')
const anchorRed = await report('anchor-red')
const anchorGreen = await report('anchor-green')
assert.equal(anchorRed.failures.length,1)
assert.deepEqual(anchorRed.failures[0].zoomTarget,{page:900,scale:1.457})
assert.deepEqual(anchorRed.failures[0].progress,[900])
assert.match(anchorRed.failures[0].error,/Offscreen jump target stayed active after zoom/)
function checkZoomTarget(item) {
  assert.deepEqual(item.zoomTarget,{page:902,scale:1.457})
  assert.deepEqual(item.progress.slice(-2),[902,903])
  assert(item.exactMs[902]>0 && item.canvasMs[903]>0)
}
assert.deepEqual(anchorGreen.failures,[])
checkZoomTarget(anchorGreen.results[0])
const windowsLate = await report('late-geometry')
const late21 = await report('late-geometry-21')
assert.equal(late21.green.version,21)
const sourceDigest = async file=>createHash('sha256').update(await readFile(new URL('../../'+file,docs))).digest('hex')
// Keep the original Windows run. The newer run uses the exact bytes from
// the Git archive. Verify each historical byte difference in memory, without
// normalizing the new input or accepting either hash for a current checkout.
const driverLines = await report('driver-line-endings')
assert.equal(driverLines.before,windowsChecks.inputsSha256)
assert.equal(driverLines.after,checks.inputsSha256)
assert.equal(driverLines.before,'9a48e52241765fa9dd6dc711d7344aaa0d817caf81d94808da92239b658b07c1')
assert.equal(driverLines.after,'ac8d0a256a3778cfeae8ccbd699f8c92be1e4bf9db23efb486783e311ab7de20')
assert.equal(driverLines.files.length,13)
const oldDrivers = new Map()
for (const {path,lines,after,before} of driverLines.files) {
  assert.match(path,/^scripts\/rebuild\/browser\/[\w-]+\.(jsx|mjs)$/)
  assert.equal(await sourceDigest(path),after)
  const body = await readFile(new URL('../../'+path,docs),'utf8')
  const rows = body.split('\n')
  const [line] = lines
  assert(lines.length===1 && Number.isSafeInteger(line) && line>=1 && line<rows.length)
  assert(!body.includes('\r'))
  rows[line-1] += '\r'
  const historical = Buffer.from(rows.join('\n'))
  assert.equal(createHash('sha256').update(historical).digest('hex'),before)
  oldDrivers.set(path,historical)
}
assert.equal(oldDrivers.size,13)
// Reconstruct the earlier aggregate over the same sorted inputs as the
// current checks, replacing only the 13 hash-verified driver byte streams.
const sourceRoot = fileURLToPath(new URL('../../',docs))
const recorded = createHash('sha256')
const inputNames = []
for (const name of browserInputs) {
  if (name.endsWith('.json')) inputNames.push(name)
  else {
    const entries = await readdir(join(sourceRoot,name),{recursive:true,withFileTypes:true})
    for (const entry of entries) if (entry.isFile()) {
      inputNames.push(relative(sourceRoot,join(entry.parentPath,entry.name)).replaceAll('\\','/'))
    }
  }
}
for (const name of inputNames.sort()) recorded.update(name).update(await readFile(join(sourceRoot,name)))
const toolFolder = 'scripts/rebuild/browser/'
for (const name of (await readdir(join(sourceRoot,toolFolder))).sort()) {
  if (!/\.(jsx|mjs)$/.test(name) || ['matrix.mjs','summary.mjs'].includes(name)) continue
  const path = toolFolder+name
  recorded.update(name).update(oldDrivers.get(path) ?? await readFile(join(sourceRoot,path)))
  oldDrivers.delete(path)
}
assert.equal(oldDrivers.size,0)
assert.equal(recorded.digest('hex'),windowsChecks.inputsSha256)
for (const late of [windowsLate,await report('late-geometry-git')]) {
  assert.equal(late.green.version,25)
  assert.deepEqual(late.red,late21.red)
  assert.equal(late.driverSha256,late21.driverSha256)
  assert.equal(late.driverSha256,await sourceDigest('scripts/rebuild/browser/late-geometry.mjs'))
  assert.equal(late.green.viewportSha256,await sourceDigest('src/reader/viewport.ts'))
  assert.notEqual(late.red.viewportSha256,late.green.viewportSha256)
  for (const set of [late.red,late.green]) {
    assert.deepEqual(set.reports.map(r=>r.dpr),[1,1.25,1.5,2])
    for (const r of set.reports) {
      assert.equal(r.suite,'late-geometry,zoom-target')
      assert.deepEqual(r.failures.map(t=>t.name),set===late.green?[]:
        ['late-neighbour-resume','late-neighbour-last','late-neighbour-jump'])
      const byName = new Map([...r.results,...r.failures].map(t=>[t.name,t]))
      assert.equal(byName.size,7)
      checkZoomTarget(byName.get('zoom-target'))
      for (const [name,page] of Object.entries({resume:900,last:1200,jump:900,redirect:940,scroll:904,zoom:902})) {
        const item = byName.get('late-neighbour-'+name)
        assert.equal(item.before.page,page)
        assert(item.after.height>item.before.height)
        if (item.error) {
          assert.equal(set,late.red)
          assert.equal(item.error,'Late geometry changed the reading page')
          assert.equal(item.after.page,name==='last'?1199:901)
        } else {
          assert.equal(item.after.page,page)
          assert(Math.abs(item.after.top-item.before.top)<=1)
        }
        assert.equal(item.progress.at(-1),item.after.page)
      }
    }
  }
}
const earlierChecks = await report('browser-checks-17')
const checks18 = await report('browser-checks-18')
const checks20 = await report('browser-checks-20')
const checks21 = await report('browser-checks-21')
const checks24 = await report('browser-checks-24')
const late24 = await report('late-geometry-24')
assert.equal(late24.green.version,24)
assert.deepEqual(late24.red,late21.red)
assert.deepEqual(late24.green.reports.map(r=>r.failures),[[],[],[],[]])
const legacyGate = (await report('browser-earlier')).previous.v12
for (const name of ['gate-continuous','gate-single']) {
  const old = legacyGate.find(t=>t.name===name)
  assert.match(old.error,/Target cannot depend on page 2 or outline/)
  assert(!old.canvasMs[900] && !old.progress.length)
  for (const subject of [earlierChecks,checks18,checks20,checks21,checks24,windowsChecks,checks]) {
    const test = subject.reports[0].results.find(t=>t.name===name)
    assert(test.firstPages[0]===900 && test.firstPages.length<=5 && !test.firstPages.includes(2))
    assert(test.selected && test.nextCanvas===901 && test.canvasMs[900]>0 && test.canvasMs[901]>0)
    assert.deepEqual(test.progress,[901])
  }
}
const fixture = new Map((await report('windows-samples')).files.map(f=>[f.path,f]))
assert.equal(checks.version,'25')
assert.equal(checks24.version,'24')
assert.notEqual(checks.inputsSha256,checks24.inputsSha256)
assert.equal(windowsChecks.version,checks.version)
assert.equal(checks21.version,'21')
assert.notEqual(checks.inputsSha256,checks21.inputsSha256)
assert.equal(await browserDigest(sourceRoot,join(sourceRoot,toolFolder)),checks.inputsSha256,
  'Browser evidence does not cover the current source, resources and test drivers')
assert.equal(checks20.version,'20')
assert.notEqual(checks.inputsSha256,checks20.inputsSha256)
assert.equal(checks18.version,'18')
assert.notEqual(checks.inputsSha256,checks18.inputsSha256)
const totals = {}
for (const [version,suiteChecks] of [['17',earlierChecks],['18',checks18],['20',checks20],['21',checks21],['24',checks24],['25',windowsChecks],['25',checks]]) {
  const gitRun = suiteChecks===checks
  const postfix = gitRun?'-git':version==='25'?'':'-'+version
  assert.deepEqual(suiteChecks.reports.map(r=>r.dpr),[1,1.25,1.5,2])
  let tests = 0
  for (const [i,r] of suiteChecks.reports.entries()) {
    assert.deepEqual(r.failures,[])
    assert.equal(r.results.length,(r.dpr===1 ? 107 : 105)+(version==='17'?0:6))
    const items = new Map(r.results.map(t=>[t.name,t]))
    assert.equal(items.size,r.results.length)
    if (version!=='17') {
      checkRevision(items,true,false)
      if (+version>=20) checkZoomTarget(items.get('unmeasured-jump-origin'))
      for (const t of earlierChecks.reports[i].results) assert(items.has(t.name),t.name)
      for (const name of ['directory-return','directory-clamp-and-late-reply','index-standby-takeover']) {
        assert(items.has(name),name)
      }
    }
    tests += items.size
  }
  let matchedPixels = 0
  for (const suite of ['browser-scan','browser-turns']) {
    const { snapshots, retirement } = await report(gitRun?suite+'-git':suite)
    const current = snapshots.find(s=>s.version===version)
    if (version!=='17') assert.equal(current.inputsSha256,suiteChecks.inputsSha256)
    assert.deepEqual(current.reports.map(r=>r.dpr),[1,1.25,1.5,2])
    for (const r of current.reports) {
      assert.deepEqual(r.failures,[])
      const items = new Map(r.results.map(t=>[t.name,t]))
      assert.equal(items.size,r.results.length)
      tests += items.size
      if (suite==='browser-scan') {
        assert.equal(items.size,version==='17'?13:14)
        if (version!=='17') checkRevision(items,false,true)
        const { transport } = items.get('raw-normal')
        assert.equal(transport.size,35000682)
        assert.equal(transport.bytes,transport.size)
        assert.equal(transport.peak,8*1024**2)
        assert.equal(transport.requests.length,16)
        let offset = 0
        for (const span of transport.requests.sort((a,b)=>a.start-b.start)) {
          assert(!span.aborted && span.status===206 && span.start===offset)
          assert(span.bytes<=8*1024**2 && span.end-span.start===span.bytes)
          offset = span.end
        }
        assert.equal(offset,transport.size)
        for (const name of ['raw-normal','raw-retry','raw-short']) {
          const item = items.get(name)
          assert(item.comparison.pixels>0 && item.comparison.differences===0)
          assert(item.transport.peak<=8*1024**2)
          matchedPixels += item.comparison.pixels
        }
        const { previews } = items.get('retire-turn-previews')
        assert(previews.count>0 && previews.detached && previews.afterJump===0 && previews.afterClose===0)
      } else {
        assert.equal(items.size,3)
        const { turns:journey } = items.get('rapid-real-reverse')
        assert.deepEqual(journey.legs.map(l=>l.steps),[60,-30,30])
        assert(journey.cadence.n===120 && !journey.wrong && !journey.late && !journey.partial)
        assert(journey.preview>0 && journey.finalMs>0 && journey.finalTiles>0)
        const { measurements:m } = items.get('blocked-keyboard-navigation')
        assert(m.steps===100 && m.labels===100 && m.peak<=8 && m.requests===m.released && !m.pending)
      }
    }
    if (version==='17' && suite==='browser-turns') {
      assert.deepEqual(retirement.before.failures.map(f=>f.name),['retire-turn-previews'])
      assert.deepEqual(retirement.after.failures,[])
    }
  }
  assert.equal(matchedPixels,27780096)
  assert.equal(tests,version==='17'?486:514)
  totals[gitRun?'25-git':version] = tests
  for (const suffix of ['1','15']) {
    const main = await report('browser-abba-dpr'+suffix+postfix)
    const repeats = [main]
    if (version==='18') repeats.push(await report('browser-quiet-dpr'+suffix))
    if (suiteChecks===windowsChecks && suffix==='1') repeats.push(await report('browser-verify-25-dpr1'))
    if (gitRun) {
      const prior = await report('browser-abba-dpr'+suffix)
      for (const key of ['sourceHashes','node','fixtures','tools','viewport','sequence']) assert.deepEqual(main[key],prior[key])
      assert.equal(main.observations[0].browser,prior.observations[0].browser)
    }
    for (const sample of repeats) {
      for (const key of ['sourceHashes','node','fixtures','tools']) assert.deepEqual(sample[key],main[key])
      assert.equal(sample.observations.map(row=>row.variant).join(''),'ABBAABBA')
      for (const item of sample.observations) {
        assert.equal(item.dpr,suffix==='15'?1.5:1)
        assert.equal(item.records.length,13)
        assert.equal(new Set(item.records.map(test=>test.name)).size,13)
        if (+version>=21 && item.variant==='A') {
          assert.equal(item.records.filter(test=>test.error).length,8)
        }
        if (item.variant==='B') assert(!item.records.some(test=>test.error))
        if (version==='25') {
          assert.equal(item.browser,main.observations[0].browser)
          const mixed = item.records.find(test=>test.name==='mixed-continuous')
          assert(mixed.documentMs>0 && mixed.geometryMs>=mixed.documentMs && mixed.canvasMs[900]>=mixed.geometryMs)
          if (item.variant==='B') {
            assert.equal(mixed.firstRequests[0],900)
            assert(mixed.distinctAtFirst<=5 && mixed.slotsAtFirst<=5)
            assert(mixed.exactMs[900]>0 && mixed.exactMs[901]>0 && mixed.titlePixels>100)
          }
        }
      }
    }
  }
}
const denseRed = await report('dense-red')
assert.equal(denseRed.failures.length,4)
assert.equal(denseRed.failures[0].nodes,40000)
const ordinary = await report('dense-ordinary')
assert.deepEqual(ordinary.failures,[])
assert.deepEqual(ordinary.results.find(r=>r.name==='reuse-dense-highlights').retained,Array(5).fill(289))
function verifyDense(rows) {
  assert.deepEqual(rows.map(r=>r.name),denseRed.failures.map(r=>r.name))
  const [pdf,...mixed] = rows
  assert(!rows.some(t=>t.error))
  assert(pdf.matches===40000 && pdf.nodes===627 && pdf.passivePaths===313)
  assert.deepEqual(pdf.navigation.map(s=>s.index),[1,0,39999,0])
  assert(pdf.navigation.every(s=>s.removed<=5))
  assert(mixed.every(t=>t.passivePaths>0 && t.colors.selected[3]>t.colors.normal[3]))
}
for (const scale of [1,1.25,1.5,2]) {
  const run = await report('dense-dpr'+String(scale).replace('.',''))
  assert.equal(run.dpr,scale)
  assert.deepEqual(run.failures,[])
  verifyDense(run.results)
}
const denseAbba = await report('dense-abba')
for (const suffix of ['1','15']) {
  assert.equal(denseAbba.sourceHashes.B,(await report('browser-abba-dpr'+suffix)).sourceHashes.B)
}
assert.equal(denseAbba.observations.map(r=>r.variant).join(''),'ABBAABBA')
assert.notEqual(denseAbba.sourceHashes.A,denseAbba.sourceHashes.B)
for (const {dpr,variant,records} of denseAbba.observations) {
  assert.equal(dpr,1.25)
  if (variant==='B') verifyDense(records)
  else {
    assert.deepEqual(records.map(r=>[r.name,r.error]),denseRed.failures.map(r=>[r.name,r.error]))
    assert(records[0].matches===40000 && records[0].nodes===40000)
  }
}
for (const name of ['browser-frequent','frequent-v']) {
  const frequent = await report(name)
  assert.equal(frequent.observations.map(r=>r.variant).join(''),'ABBA')
  if (name==='frequent-v') {
    assert.equal(frequent.sourceHashes.B,denseAbba.sourceHashes.B)
    assert.equal(frequent.fixtures['extra/background-12000.pdf'],fixture.get('extra/background-12000.pdf').sha256)
  }
  for (const run of frequent.observations) {
    const { search } = run.records[0]
    assert.equal(search.pages,12000)
    assert.equal(search.final.count,2268000)
    assert.deepEqual(search.navigation.map(step=>step.ordinal),[2268000,1,2,11152,11151])
  }
}
const candidate17 = await report('windows-17')
const turns17 = await report('windows-turns-17')
const desktop = await report('windows-final')
const candidate21 = await report('windows-final-21')
const resized = await report('windows-resized')
assert.deepEqual(resized.releases,candidate21.releases)
assert.deepEqual(resized.environment,candidate21.environment)
assert.equal(resized.measurements.length,32)
for (const name of ['indexing','idle','single','compact']) {
  const runs = resized.measurements.filter(r=>r.scenario===name)
  assert.equal(runs.map(r=>r.variant).join(''),'ABBAABBA')
  for (const r of runs) {
    assert(r.isolated && r.shutdowns.length===1 && r.shutdowns[0].withinLimit && r.shutdowns[0].code===0)
    assert.deepEqual(r.programs,[candidate21.releases[r.variant]])
    assert.equal(r.pass,r.variant==='B')
    assert.equal(r.hash,fixture.get(r.sample).sha256)
  }
}
const mismatch = resized.interruption
assert(!mismatch.pass && mismatch.position===33 && mismatch.variant==='A' && mismatch.scenario==='long')
assert.deepEqual(mismatch.raw.programs,[candidate21.releases.A])
assert.equal(mismatch.raw.hash,fixture.get('extra/background-12000.pdf').sha256)
assert(mismatch.raw.isolated && mismatch.raw.shutdowns[0].code===0 && mismatch.raw.shutdowns[0].withinLimit)
assert.deepEqual(mismatch.raw.environment,{...candidate21.environment,width:960,height:1036})
assert.equal(desktop.environment.width,1280)
assert.equal(desktop.environment.height,860)
const stalled = await report('windows-stalled')
assert.equal(stalled.exeSha256,desktop.releases.A)
assert(!stalled.pass && stalled.isolated && stalled.first===null && stalled.slotCount===0)
assert.equal(stalled.error,'Timeout during diagnostic after missed open deadline')
assert.deepEqual([stalled.deadlineMs,stalled.diagnosticTimeoutMs],[12000,90000])
assert.equal(stalled.indexJob.state,'Done')
assert(stalled.indexJob.elapsedMs>15000 && stalled.observedPdfProtocolRequests===0)
// Same v1.2 tree. The second build additionally checks for hard links
// throughout the temporary data, log and browser directories.
assert.equal(candidate17.releases.A,'20de49bcfc2d5f8588f9c54938d8d84cbdb92f25215cc86ae622674409d29a4d')
assert.equal(desktop.releases.A,'c2689ad3eb70512879328ae871ef7ae6d03717636724fb6811392f9b9a3f7816')
const release = await report('release-rust')
assert.equal(release.programSha256,desktop.releases.B)
assert.deepEqual([release.platform,release.arch,release.version],['win32','x64','1.3.0'])
assert.equal(release.restoreSha256,(await report('index-restore')).executableSha256)
assert.match((await report('index-restore')).suite,/15 passed; 0 failed; 0 ignored/)
assert(release.main.passed>=188)
const cargo = await report('cargo-tests')
assert.equal(cargo.command,'cargo test --locked --offline --manifest-path src-tauri/Cargo.toml')
assert.match(cargo.source,/^[0-9a-f]{40}$/)
assert.deepEqual(cargo.summaries.map(line=>{
  const match = /^test result: ok\. (\d+) passed; 0 failed; (\d+) ignored; 0 measured; 0 filtered out; finished in [\d.]+s$/.exec(line.trim())
  assert(match,line)
  return [+match[1],+match[2]]
}),[[release.main.passed,5],[0,0],[0,1],[0,1],[0,0]])
const regressionsPdf = await report('extract-regressions')
assert.deepEqual(regressionsPdf.prior.acceptedPartial,['hex then flate','null','png'])
assert(regressionsPdf.prior.wrongNestedFont && !regressionsPdf.corrected.wrongNestedFont)
assert.deepEqual(regressionsPdf.corrected.acceptedPartial,[])
assert.deepEqual(Object.keys(regressionsPdf.prior.tests),Object.keys(regressionsPdf.corrected.tests))
assert.equal(Object.keys(regressionsPdf.prior.tests).length,9)
assert.equal(Object.values(regressionsPdf.prior.tests).filter(s=>s==='FAILED').length,4)
assert(Object.values(regressionsPdf.corrected.tests).every(s=>s==='ok'))
for (const name of ['nested_graphics_states_restore_the_text_font_even_across_text_objects',
  'flate_requires_complete_data_with_default_and_indirect_params','flate_requires_complete_data_inside_a_filter_chain',
  'flate_requires_complete_data_before_png_prediction']) {
  assert(release.main.tests.some(test=>test.endsWith('::'+name)))
  assert.equal(regressionsPdf.prior.tests[name],'FAILED')
}
assert.equal(new Set(release.main.tests).size,release.main.passed)
for (const name of ['incomplete_scan_cannot_transfer_reading_data_to_a_replacement',
  'v12_nested_roots_keep_ownership_and_import_unrelated_books',
  'concurrent_nested_scans_recheck_claims_between_batches',
  'future_observations_require_two_seconds_between_walks_and_do_not_bridge_a_gap',
  'a_stable_future_rename_cycle_larger_than_the_window_settles_together',
  'early_changes_invalidate_the_whole_future_fingerprint_even_if_reverted',
  'future_observations_rotate_past_a_full_window_of_unstable_files',
  'future_observations_bound_active_roots_and_expire_removed_roots',
  'far_future_files_settle_independently_across_roots_and_replacements',
  'extreme_clock_skew_cannot_park_a_reindex_or_move_probe_until_tomorrow',
  'a_due_move_probe_does_not_bypass_another_replacement_with_a_future_mtime',
  'a_font_decompression_limit_failure_must_not_publish_fallback_text',
  'plate_pixels_drop_while_text_form_and_indirect_identity_survive',
  'image_reused_for_text_or_encoding_is_loaded_intact_before_publication',
  'unreadable_xref_root_keeps_the_unfiltered_reconstruction_path',
  'text_loader_keeps_password_errors_cjk_fonts_and_scanned_pages']) {
  assert(release.main.tests.some(t=>t.endsWith('::'+name)),name)
}
assert.equal(release.ignored.passed,5)
assert.equal(release.main.ignored,release.ignored.passed)
assert.equal(release.ignored.filtered,release.main.passed)
assert.deepEqual(release.realPdf,{pages:1200,withText:1200,chars:244869})
assert.deepEqual(release.index.map(r=>r.pages),[1200,12000])
for (const r of release.index) {
  const pdf = fixture.get(r.pages===1200 ? 'reader/mixed-1200.pdf' : 'extra/background-12000.pdf')
  assert.equal(r.fixtureSha256,pdf.sha256)
  assert.equal(r.fileBytes,pdf.bytes)
  assert(r.worker.batchUs.n===r.pages/8 && r.worker.decodeUs.n===r.pages && r.elapsedUs>0)
  const requests = r.foreground.progressUs.n
  assert(requests>0 && r.foreground.handleUs.n===requests*4)
  for (const name of ['urlUs','searchUs','saveUs','writeHoldUs','writeWaitUs']) {
    const s = r.foreground[name]
    assert(s.n===requests && s.p50<=s.p95 && s.p95<=s.max)
  }
}
assert.deepEqual(release.imports.map(r=>[r.books_a,r.books_b,r.commonmark]),[[201,3,204],[2001,3,2004]])
for (const i of release.imports) {
  assert(i.opened && i.resume && i.remaining===3 && i.queue_a===i.books_a && i.listed_a===i.books_a)
}
assert.equal(release.catalog.books,100000)
const memoryStudy = await report('index-volume')
for (const other of ['index-volume','index-volume-repeat','index-volume-third','index-volume-21']) {
  const observed = await report(other)
  if (other==='index-volume-21') {
    assert.equal(observed.releases.A,memoryStudy.releases.A)
    assert.notEqual(observed.releases.B,memoryStudy.releases.B)
  } else assert.deepEqual(observed.releases,memoryStudy.releases)
  for (const [i,row] of observed.cases.entries()) {
    for (const key of ['textSha256','metaSha256','chars','textBytes']) {
      assert.equal(row.runs[0][key],memoryStudy.cases[i].runs[0][key])
    }
  }
  await verifyExtractor(observed)
}
const previousEngine = await report('index-engine')
const engine = await report('index-engine-21')
assert.equal(engine.reference,'f094f0ef190482f77973cf6935f91f5d4b14e57b')
for (const [name,hash] of [['extract.rs',engine.extractorSha256],['pdf_input.rs',engine.inputSha256]]) {
  const source = await readFile(new URL('../../src-tauri/src/index/'+name,docs))
  assert.equal(createHash('sha256').update(source).digest('hex'),hash)
}
assert.equal(engine.records.length,27)
assert.equal(previousEngine.records.length,engine.records.length)
for (const [i,row] of engine.records.entries()) {
  for (const key of ['fixture','sha256','equal','result','legacyResult']) {
    assert.deepEqual(row[key],previousEngine.records[i][key],row.fixture+' '+key)
  }
}
assert.deepEqual(engine.records.filter(r=>!r.equal).map(r=>r.fixture),['linearized.pdf'])
async function verifyExtractor(memoryStudy) {
assert.equal(memoryStudy.testSha256,createHash('sha256')
  .update(await readFile(new URL('../../src-tauri/tests/index_volume.rs',docs))).digest('hex'))
assert.notEqual(memoryStudy.releases.A,memoryStudy.releases.B)
assert.deepEqual(memoryStudy.cases.map(t=>t.name),['plates','long','raw','mixed'])
for (const {name,runs,path,sha256} of memoryStudy.cases) {
  const pdf = fixture.get(path)
  assert.equal(pdf.sha256,sha256)
  assert.equal(runs.map(r=>r.variant).join(''),'ABBAABBA')
  for (const r of runs) {
    assert(r.case===name && r.pages===pdf.pages && r.fileBytes===pdf.bytes)
    assert.equal(r.nonempty,name==='raw'?0:pdf.pages)
    for (const key of ['textSha256','metaSha256','chars','textBytes']) assert.equal(r[key],runs[0][key])
    for (const key of ['textSha256','metaSha256']) assert.match(r[key],/^[a-f0-9]{64}$/)
    assert(r.elapsedUs>=r.lastPageUs && r.lastPageUs>=r.openUs && r.openUs>0)
    const {start,opened,lastPage,returned} = r.memory
    for (const snap of [start,opened,lastPage,returned]) {
      assert(snap.peakWorkingSetBytes>=snap.workingSetBytes && snap.workingSetBytes>0)
      assert(snap.peakPagefileBytes>=snap.pagefileBytes && snap.pagefileBytes>0)
    }
  }
  if (name==='plates') {
    const peaks = v=>runs.filter(r=>r.variant===v).map(r=>r.memory.returned.peakWorkingSetBytes)
    assert(Math.max(...peaks('B')) < Math.min(...peaks('A')))
  }
}
}
for (const field of ['home','roots','folders','first','last','scoped','folder','filtered']) {
  assert(release.catalog[field].length===11 && release.catalog[field].every(n=>n>0))
}
const standbyRun = await report('windows-standby')
const { standby:s } = standbyRun
assert(standbyRun.isolated && standbyRun.hash===fixture.get(standbyRun.sample).sha256)
assert(s.held && s.denied==='E_BUSY' && s.initial==='external' && s.queued===1)
assert(s.owner==='local' && s.takeoverMs>0 && s.paused && s.indexed===1)
assert(standbyRun.shutdowns.length===1 && standbyRun.shutdowns[0].withinLimit && !standbyRun.shutdowns[0].code)

const profiles = (await report('windows-turn-profile')).records
assert.equal(profiles.length,44)
assert.equal(new Set(profiles.map(r=>r.file)).size,profiles.length)
for (const variant of ['A2','BHG','BHJDG','BG','BGK','BJDG','BJG','F','FD','FG','FGK','G']) {
  const repeat = variant==='BHG' || variant==='BHJDG'
  for (const layout of repeat ? ['range'] : ['compact','range']) {
    for (const rate of [1,3]) {
      const mode = repeat ? 'repeat' : 'rapid'
      const row = profiles.find(r=>r.file===['diag-turn',variant,layout,mode,rate].join('-')+'.json')
      assert(row && row.variant===variant && row.layout===layout && row.mode===mode && row.rate===rate)
      const pdf = fixture.get('transport/'+layout+'-1200.pdf')
      assert.equal(row.hash,pdf.sha256)
      assert(row.frames.n===(repeat ? 400 : 100) && row.blank>=0 && row.blank<=row.frames.n)
      assert(!row.lag && row.slots===1 && row.settleMs>0 && row.peakCacheBytes<=256*1024**2)
      assert(row.ranges.length && row.ranges.length===row.headersMs.n)
      for (const [,start,end,ms] of row.ranges) {
        assert(start>=0 && end>start && end<=pdf.bytes && end-start<=8*1024**2 && Number.isFinite(ms))
      }
      assert.equal(row.ranges.reduce((sum,[,start,end])=>sum+end-start,0),row.rangeBytes)
    }
  }
}
const partialProfile = await report('windows-turn-profile-partial')
assert(partialProfile.isolated && partialProfile.profile.ranges.length===57)
assert.equal(partialProfile.profile.ranges.filter(r=>!Number.isFinite(r.headersMs)).length,1)
assert.equal(profiles.find(p=>p.file==='diag-turn-F-range-rapid-3.json').ranges.length,57)

const turns = await report('windows-turns')
const partial = await report('windows-interrupted')
const timeout = await report('windows-timeout')
assert.deepEqual(partial.releases,candidate17.releases)
assert.equal(partial.measurements.map(m=>m.variant).join(''),'ABBAABBAABBA')
assert(partial.measurements.filter(m=>m.variant==='B').every(m=>m.pass))
assert(timeout.position===partial.measurements.length+1 && !timeout.pass && timeout.variant==='A')
assert(timeout.probe.first>0 && !timeout.probe.exact && timeout.probe.uncoveredPx>1)
for (const name of ['windows-contended','windows-burst']) {
  const run = await report(name)
  const stop = await report(name+'-timeout')
  assert.deepEqual(run.releases,partial.releases)
  assert.equal(run.measurements.map(r=>r.variant).join(''),'ABBAABBA')
  assert.equal(stop.variant,'A')
  assert(!stop.pass && stop.position===9 && stop.probeLimitMs===12000 && stop.probe.peakSlots===0)
  assert(run.measurements.some(m=>m.host.busyPercent>=90))
  assert(run.measurements.every(m=>m.scenario==='idle' && (m.variant==='A' ?
    !m.pass && m.exercise.blankFrames===60 : m.pass && !m.exercise.blankFrames && !m.exercise.holeFrames)))
}
const longRuns = ['natural-60','retention-60','plates-60']
for (const [name,cycles,history] of [['soak-12',12],['soak-60',60],
  ...longRuns.flatMap(key=>[[key,60,true],[key,60,false]])]) {
  const run = await report('windows-'+name+(history?'-21':''))
  assert(run.isolated && run.version==='1.3.0' && run.mode==='single')
  assert.equal(run.sample,name==='plates-60'?'extra/plates-1200.pdf':'transport/range-1200.pdf')
  assert.equal(run.hash,fixture.get(run.sample).sha256)
  assert(run.shutdowns.length===1 && run.shutdowns[0].withinLimit && run.shutdowns[0].code===0)
  const {base,runs,rest,collected} = run.soak
  assert.equal(runs.length,cycles)
  for (const [i,{trip,home,samples}] of runs.entries()) {
    assert.equal(trip.mode,i%2?'repeat':'rapid')
    assert(trip.steps===100 && trip.framesMs.n===(i%2?400:100))
    assert(trip.start===900 && trip.final===1000 && trip.settleMs>0 && trip.gap<=1 && !trip.lag)
    assert(samples>10 && trip.peakSlots===1 && trip.peakCacheBytes<=256*1024**2)
    assert(home.page.timeOrigin===base.page.timeOrigin && !home.page.slots && !home.page.mounted)
    assert(home.page.opens===i+1 && home.page.closes===i+1)
    assert.equal(home.page.pixels,0)
    if (history===true) {
      checkTurns(trip,{historical:true})
      if (name==='plates-60' && trip.mode==='rapid') {
        assert.deepEqual([trip.blank,trip.currentBlank,trip.seenPages,trip.peakMounted,trip.pagesCommitted],[100,100,0,0,1])
      }
    } else if (history===false) {
      checkTurns(trip)
      assert.equal(runs[i].savedPage,1000)
      const {width,height,dpr} = desktop.environment
      assert.deepEqual(base.page.viewport,[width,height,dpr])
      assert.deepEqual(home.page.viewport,base.page.viewport)
    }
  }
  if (history===false) for (const s of [rest,collected,...(run.soak.checkpoints??[])]) {
    assert.deepEqual(s.page.viewport,base.page.viewport)
  }
  assert(rest.page.opens===cycles && rest.page.closes===cycles)
  assert(collected.page.sampled>=cycles && !collected.page.retained && !collected.page.pixels)
  if (name==='retention-60' || name==='plates-60') {
    const checks = run.soak.checkpoints
    assert.deepEqual(checks.map(c=>c.page.closes),[10,20,30,40,50,60])
    for (const c of checks) {
      assert(c.page.opens===c.page.closes && !c.page.slots && !c.page.mounted && !c.page.pixels)
      assert(c.working.webViewPrivate>0 && c.working.rendererPrivate>0)
    }
  } else assert(!run.soak.checkpoints)
}
const retained = await Promise.all(['natural','retention','plates'].map(k=>report('windows-'+k+'-60')))
const memoryTables = await readFile(new URL('retention-tables.md',docs),'utf8')
assert.equal(memoryTables.replaceAll('\r\n','\n'),retentionTables(retained),'Stale retention tables')
const retained21 = await Promise.all(['natural','retention','plates'].map(k=>report('windows-'+k+'-60-21')))
const priorMemory = await readFile(new URL('retention-tables-21.md',docs),'utf8')
assert.equal(priorMemory.replaceAll('\r\n','\n').replaceAll('-21.json)','.json)'),retentionTables(retained21))
const plateBlanks = r=>['rapid','repeat'].map(mode=>r.soak.runs.filter(s=>s.trip.mode===mode)
  .reduce((sum,s)=>sum+s.trip.blank,0))
assert.deepEqual(plateBlanks(retained21[2]),[3000,5932])
assert(plateBlanks(retained[2]).every((n,i)=>n<plateBlanks(retained21[2])[i]))
const plateProfiles = (await report('windows-plate-profile')).records
const observedPrograms = new Map()
for (const row of plateProfiles) {
  assert.equal(row.layout,'plates')
  assert.equal(row.hash,fixture.get('extra/plates-1200.pdf').sha256)
  assert.deepEqual(row.environment,candidate21.environment)
  assert.equal(row.programs.length,1)
  const hash = row.programs[0]
  assert.match(hash,/^[a-f0-9]{64}$/)
  if (observedPrograms.has(row.variant)) assert.equal(observedPrograms.get(row.variant),hash)
  observedPrograms.set(row.variant,hash)
  assert.equal(row.turns.mode,row.mode)
  assert.equal(row.turns.blank,row.blank)
  checkTurns(row.turns,{historical:!row.turns.finalProof,diagnostic:true})
  assert(row.tiles.length===100 && row.ranges.length===row.headersMs.n)
  const times = row.ranges.map(([,begin,end,ms])=>{
    assert(begin>=0 && end>begin && end<=fixture.get('extra/plates-1200.pdf').bytes &&
      end-begin<=8*1024**2 && Number.isFinite(ms))
    return ms
  }).sort((a,b)=>a-b)
  assert.equal(row.headersMs.p95,times[Math.ceil(times.length*.95)-1])
  assert.equal(row.ranges.reduce((sum,[,start,end])=>sum+end-start,0),row.rangeBytes)
  // The separate profile ends after the CDP response to the timing probe.
  // Any extra starts or completions must be after settling the last page.
  for (const [kind,id] of [['tile-start',0],['tile-ready',1]]) {
    const events = row.tiles.flat().filter(t=>t[1]===id)
    const count = row.counts[kind]
    assert(events.length>=count)
    for (const extra of events.slice(count)) {
      assert(row.tiles.at(-1).includes(extra) && extra[0]>=row.turns.settleMs && extra[2]!==0)
    }
  }
}
assert.equal(observedPrograms.get('21'),candidate21.releases.B)
for (const variation of ['P','PR','PRV','PRVW','PRVWX','PRWXZ','PRVWY','PRVWU','PRVWT']) {
  assert(observedPrograms.has(variation))
}
for (const [key,expected] of [['PRVW',[1881,344]],['PRVWU',[1981,343]]]) {
  const run = await report('windows-'+key.toLowerCase()+'-60')
  assert(run.isolated && run.shutdowns.length===1 && run.shutdowns[0].withinLimit && !run.shutdowns[0].code)
  assert.deepEqual(run.programs,[observedPrograms.get(key)])
  assert.equal(run.hash,fixture.get('extra/plates-1200.pdf').sha256)
  assert.equal(run.soak.runs.length,60)
  assert.deepEqual(plateBlanks(run),expected)
  assert(!run.soak.collected.page.retained && !run.soak.collected.page.pixels)
  for (const [i,r] of run.soak.runs.entries()) {
    assert.equal(r.trip.mode,i%2?'repeat':'rapid')
    assert.deepEqual(r.home.page.viewport,[1280,860,1.5])
    assert(!r.home.page.mounted && !r.home.page.slots && r.home.page.closes===i+1)
    checkTurns(r.trip,{historical:key==='PRVW'})
    if (key!=='PRVW') assert.equal(r.savedPage,1000)
  }
}
const leadProfiles = await report('windows-plate-lead')
const individual = plateProfiles.filter(r=>r.mode==='rapid' && !r.variant.includes('T'))
assert.deepEqual(leadProfiles.map(r=>r.variant),individual.map(r=>r.variant))
for (const [i,profile] of leadProfiles.entries()) {
  const original = individual[i]
  assert.equal(profile.blank,original.turns.blank)
  const mid = profile.pages.filter(p=>p.page>900 && p.page<1000)
  assert.deepEqual(mid.map(p=>p.page),Array.from({length:99},(_,i)=>i+901))
  const byLead = lead => profile.distribution.find(g=>g.lead===lead)
  for (const [name,subset] of [['901-999',mid],['>=3',mid.filter(p=>p.lead>=3)],
    ['<3',mid.filter(p=>p.lead!==null && p.lead<3)],['no body',mid.filter(p=>p.lead===null)]]) {
    const group = byLead(name)
    assert.equal(group.pages,subset.length)
    for (const field of ['started','ready','anyReady']) assert.equal(group[field],subset.filter(p=>p[field]).length)
  }
  const body = original.ranges.filter(([,begin,end])=>end-begin>300*1024)
  const requests = profile.pages.filter(p=>p.lead!==null).map(p=>p.page-p.lead)
  assert.deepEqual(requests.sort((a,b)=>a-b),body.map(r=>r[0]).sort((a,b)=>a-b))
  const raster = original.tiles.flatMap((events,i)=>events.map(([,kind,offset,scale])=>[901+i+offset,kind,scale]))
  for (const p of mid) {
    assert.equal(p.started,raster.some(([page,k,s])=>page===p.page && !k && s<1.5))
    assert.equal(p.ready,raster.some(([page,k,s])=>page===p.page && k && s<1.5))
    assert.equal(p.anyReady,raster.some(([page,k])=>page===p.page && k))
  }
}
const release22 = await report('release-rust-22')
assert.equal(release22.programSha256,observedPrograms.get('22'))
assert.equal(release22.restoreSha256,(await report('index-restore-22')).executableSha256)
assert.notEqual(release22.programSha256,desktop.releases.B)
const dense22 = await report('windows-plates-60-22')
assert.deepEqual(dense22.programs,[release22.programSha256])
assert.deepEqual(plateBlanks(dense22),[1839,338])
assert(dense22.isolated && dense22.soak.runs.length===60 && dense22.soak.checkpoints.length===6)
for (const [i,run] of dense22.soak.runs.entries()) {
  checkTurns(run.trip)
  assert.equal(run.trip.mode,i%2?'repeat':'rapid')
  assert.equal(run.savedPage,1000)
  assert.deepEqual(run.home.page.viewport,[1280,860,1.5])
}
assert(!dense22.soak.collected.page.retained && !dense22.soak.collected.page.pixels)
const release23 = await report('release-rust-23')
assert.equal(release23.programSha256,observedPrograms.get('23'))
assert.equal(release23.restoreSha256,(await report('index-restore-23')).executableSha256)
assert.notEqual(release23.programSha256,desktop.releases.B)
const release24 = await report('release-rust-24')
assert.equal(release24.programSha256,observedPrograms.get('24'))
assert.equal(release24.restoreSha256,(await report('index-restore-24')).executableSha256)
assert.notEqual(release24.programSha256,desktop.releases.B)
const dense24 = await report('windows-plates-60-24')
assert.deepEqual(dense24.programs,[release24.programSha256])
assert.deepEqual(plateBlanks(dense24),[1067,361])
assert(dense24.isolated && dense24.soak.runs.length===60 && dense24.soak.checkpoints.length===6)
for (const [i,run] of dense24.soak.runs.entries()) {
  checkTurns(run.trip)
  assert.equal(run.trip.mode,i%2?'repeat':'rapid')
  assert.equal(run.savedPage,1000)
  assert.deepEqual(run.home.page.viewport,[1280,860,1.5])
}
assert(!dense24.soak.collected.page.retained && !dense24.soak.collected.page.pixels)
const pressureProfiles = (await report('windows-pressure')).records
assert.deepEqual(pressureProfiles.map(r=>r.variant),['23','E','I','N','O'])
for (const [i,r] of pressureProfiles.entries()) {
  assert.equal(r.hash,fixture.get('extra/plates-1200.pdf').sha256)
  assert.deepEqual(r.environment,desktop.environment)
  assert.deepEqual(r.programs,[observedPrograms.get(r.variant)])
  assert.equal(r.rate,3)
  assert.equal(r.mode,'rapid')
  assert.equal(r.tiles.length,100)
  assert.equal(r.turns.shownAndCommitted,[0,0,13,4,0][i])
  checkTurns(r.turns,{diagnostic:!r.turns.shownAndCommitted})
  assert.equal(r.turns.blank,r.blank)
  assert.equal(r.headersMs.n,r.ranges.length)
  assert.equal(r.rangeBytes,r.ranges.reduce((sum,[,begin,end])=>sum+end-begin,0))
}
const plateCases = [['platesRapid','rapid'],['platesRepeat','repeat']]
const slowCases = [['platesSlow','rapid']]
const repeatCases = [['platesRepeat','repeat'],['platesRepeatSlow','repeat']]
const repeatTrials = [
  ['K0',[[38,48],[576,326]]],
  ['K3',[[41,24],[582,305]]],
]
for (const [file,A,B,cases] of [
  ['windows-plate-turns-22',candidate21.releases.B,release22.programSha256,plateCases],
  ['windows-plate-distance',release22.programSha256,observedPrograms.get('S'),plateCases.slice(0,1)],
  ['windows-plate-turns-23',candidate21.releases.B,release23.programSha256,plateCases],
  ['windows-plates-cadence',release23.programSha256,observedPrograms.get('I'),plateCases.slice(0,1)],
  ['windows-plates-cadence-slow',release23.programSha256,observedPrograms.get('I'),slowCases],
  ...repeatTrials.map(([id])=>['windows-plates-repeat-'+id.toLowerCase(),
    observedPrograms.get('24'),observedPrograms.get(id),repeatCases]),
  ['windows-plates-pressure-24',release23.programSha256,release24.programSha256,slowCases],
  ['windows-plate-turns-24',candidate21.releases.B,release24.programSha256,plateCases],
  ['windows-plates-pressure',release23.programSha256,desktop.releases.B,slowCases],
  ['windows-plate-turns',candidate21.releases.B,desktop.releases.B,plateCases],
]) {
  const plateTurns = await report(file)
  assert.deepEqual(plateTurns.releases,{A,B})
  assert.deepEqual(plateTurns.environment,desktop.environment)
  assert.equal(plateTurns.rounds,2)
  assert.equal(plateTurns.measurements.length,cases.length*8)
  for (const [scenario,mode] of cases) {
    const rows = plateTurns.measurements.filter(r=>r.scenario===scenario)
    assert.equal(rows.map(r=>r.variant).join(''),'ABBAABBA')
    if (scenario.endsWith('Slow') || cases===repeatCases) assert(plateTurns.tuning)
    const priorFailure = file==='windows-plate-turns-23' && mode==='rapid'
    if (priorFailure) {
      assert.deepEqual(rows.filter(r=>r.variant==='B').map(r=>r.turns.shownAndCommitted),[27,2,0,0])
      assert.deepEqual(rows.filter(r=>r.variant==='B').map(r=>r.pass),[true,true,false,false])
    }
    for (const r of rows) {
      assert.equal(r.hash,fixture.get('extra/plates-1200.pdf').sha256)
      assert.equal(r.sample,'extra/plates-1200.pdf')
      assert.deepEqual(r.programs,[plateTurns.releases[r.variant]])
      assert(r.isolated && r.version==='1.3.0' && r.mode==='single' && r.savedPage===1000)
      assert(r.shutdowns.length===1 && r.shutdowns[0].withinLimit && r.shutdowns[0].code===0)
      assert(r.memoryStats.minChildren>1 && r.memoryStats.sampleCount>10 && r.host.busyPercent>=0)
      assert(!r.home.slots && !r.home.canvases && !r.openDeadlineMiss && r.turns.layoutMs.p95<8)
      assert.equal(r.turns.mode,mode)
      assert.equal(r.cpuRate ?? 1,scenario.endsWith('Slow')?3:1)
      if (cases===repeatCases) assert(r.pass)
      const recordedMiss = (r.variant==='A' || priorFailure) && !r.turns.shownAndCommitted
      checkTurns(r.turns,{diagnostic:recordedMiss})
      if (recordedMiss) {
        assert.equal(r.pass,false)
        assert.equal(r.assertion,noIntermediate)
      } else assert(r.pass && r.turns.shownAndCommitted>0)
    }
    const totalBlank=variant=>rows.filter(r=>r.variant===variant).reduce((n,r)=>n+r.turns.blank,0)
    if (cases===repeatCases) {
      const trial = repeatTrials.find(([id])=>observedPrograms.get(id)===B)
      assert.deepEqual([totalBlank('A'),totalBlank('B')],trial[1][scenario.endsWith('Slow')?1:0])
    } else if (file==='windows-plates-cadence') {
      // This archived, unthrottled trial regressed by four samples.
      assert.deepEqual([totalBlank('A'),totalBlank('B')],[54,58])
    } else assert(totalBlank('B')<totalBlank('A'),scenario+' must improve over the paired baseline')
  }
}
// The first K3 comparison ended after a single throttled ABBA. Preserve
// the interrupted data separately, without folding it into the full trial.
const partialK3 = await report('windows-plates-repeat-k3-partial')
assert.deepEqual(partialK3.releases,{A:release24.programSha256,B:observedPrograms.get('K3')})
assert.deepEqual(partialK3.environment,desktop.environment)
assert.equal(partialK3.measurements.map(r=>r.variant).join(''),'ABBAABBAABBA')
assert.deepEqual(partialK3.measurements.map(r=>r.turns.blank),[12,6,6,10,11,6,6,11,146,95,192,181])
for (const [i,r] of partialK3.measurements.entries()) {
  assert.equal(r.scenario,repeatCases[i<8?0:1][0])
  assert.equal(r.hash,fixture.get('extra/plates-1200.pdf').sha256)
  assert.deepEqual(r.programs,[partialK3.releases[r.variant]])
  assert(r.pass && r.isolated && r.savedPage===1000 && r.shutdowns[0].withinLimit)
  checkTurns(r.turns)
}
const retired = await report('turns-tu')
assert.equal(retired.releases.B,candidate17.releases.B)
assert.equal(retired.measurements.map(m=>m.variant).join(''),'ABBAABBA')
for (const r of retired.measurements) {
  assert(r.pass && r.isolated && r.turns.framesMs.n===100 && r.turns.lag===0)
  assert(r.turns.settleMs>0 && r.turns.final===1000 && r.savedPage===1000)
  assert(r.turns.peakCacheBytes<=256*1024**2)
}
const peaks = variant=>retired.measurements.filter(m=>m.variant===variant).map(m=>m.turns.peakCacheBytes)
assert(Math.max(...peaks('B')) < Math.min(...peaks('A')))
const closing = await report('windows-shutdown')
assert.equal(closing.final.exe,candidate17.releases.B)
for (const name of ['legacy','diagnostic','final']) {
  assert.equal(closing[name].runs.length,12)
  for (const item of closing[name].runs) {
    assert(item.isolated && item.hash===fixture.get('extra/raw-35mp.pdf').sha256)
    assert(item.scan.dark>0 && item.scan.light>0 && item.exact>0)
    if (name==='final') {
      assert(item.close.withinLimit && item.close.code===0)
      assert.equal(typeof item.close.differentWindow,'boolean')
    }
  }
}
assert(closing.diagnostic.runs.some(t=>!t.close.withinLimit && t.close.state?.responding && !t.close.panic))
assert(closing.windowSelectionCheck.differentWindow && closing.windowSelectionCheck.withinLimit)
function verifyDesktop(desktop,turns) {
  assert.deepEqual(turns.releases,desktop.releases)
  assert.deepEqual(turns.environment,desktop.environment)
  for (const observation of [desktop,turns]) {
    assert(observation.rounds>=2 && !observation.tuning)
    for (const r of observation.measurements) {
      assert.equal(r.hash,fixture.get(r.sample).sha256)
      assert(r.isolated && r.shutdowns.length===1 && r.shutdowns[0].withinLimit && r.shutdowns[0].code===0)
      assert.equal(typeof r.shutdowns[0].differentWindow,'boolean')
      assert(r.home.slots===0 && r.home.canvases===0 && r.memoryStats.sampleCount>10)
      if (r.variant==='B') {
        assert(r.pass && !r.openDeadlineMiss && r.version==='1.3.0' && r.peakHeld<=8*1024**2)
        assert(r.exact>0 && r.exact>=r.first && r.uncoveredPx<=1)
      } else if (r.openDeadlineMiss) {
        assert(!r.pass && r.first>0 && !r.exact)
        assert.equal(r.deadline.limitMs,12000)
        assert.equal(r.afterDeadline.first,r.first)
        assert.match(r.assertion,/Timeout during page and exact tiles/)
      }
    }
  }
  for (const kind of ['rapid','repeat','scroll']) {
    const records = turns.measurements.filter(r=>r.scenario===kind)
    assert.equal(records.map(r=>r.variant).join(''),'ABBA'.repeat(turns.rounds))
    for (const r of records.filter(r=>r.variant==='B')) {
      assert.equal(r.turns.mode,kind)
      assert.equal(r.turns.framesMs.n,{rapid:100,repeat:400,scroll:240}[kind])
      assert.equal(r.turns.start,900)
      assert(r.turns.gap<=1 && r.turns.settleMs>0 && r.turns.lag===0)
      assert(r.turns.peakCacheBytes<=256*1024**2 && r.turns.layoutMs.p95<8)
      assert(r.turns.peakSlots<=(kind==='scroll'?6:1))
      assert.equal(r.savedPage,r.turns.final)
      if (kind==='scroll') assert(r.turns.final>900)
      else assert.equal(r.turns.final,1000)
    }
  }
  assert.equal(desktop.platform,'win32')
  assert(!desktop.tuning)
  assert(desktop.rounds>=2 && desktop.releases.A!==desktop.releases.B)
  const scenarios = Object.keys(desktop.summary)
  for (const key of ['idle','indexing','single','compact','long','raw']) assert(scenarios.includes(key))
  for (const scenario of scenarios) {
    const runs = desktop.measurements.filter(r=>r.scenario===scenario)
    assert.equal(runs.map(row=>row.variant).join(''),'ABBA'.repeat(desktop.rounds))
    for (const variant of 'AB') {
      const cohort = runs.filter(r=>r.variant===variant)
      const stats = desktop.summary[scenario][variant]
      assert.equal(stats.n,cohort.length)
      assert.equal(stats.failures,cohort.filter(r=>!r.pass).length)
      const firsts = cohort.map(r=>r.first).sort((a,b)=>a-b)
      assert.equal(stats.firstMs.median, +((firsts[desktop.rounds-1]+firsts[desktop.rounds])/2).toFixed(3))
    }
    for (const r of runs) {
      assert(r.isolated)
      assert.equal(r.hash,fixture.get(r.sample).sha256)
      assert.equal(r.version,r.variant==='A'?'1.2.0':'1.3.0')
      if (r.variant==='A') continue
      assert(r.pass && r.exact>=r.first && r.first>0 && r.uncoveredPx<=1)
      if (scenario!=='raw') assert(r.firstPages[0]===900 && r.firstPages.length<=5 && r.peakSlots<=6 && r.selectable>0)
      if (r.sourceBytes>8*1024**2) {
        assert.equal(r.transport.length,r.protocolCount)
        assert.equal(new Set(r.transport.map(row=>row.id)).size,r.protocolCount)
        assert(r.transport.every(t=>t.status===206 && t.bytes<=8*1024**2 && t.headers>=t.start))
        assert.equal(r.transport.reduce((sum,t)=>sum+t.bytes,0),r.bytes)
      }
      if (['idle','indexing','volumeIndex'].includes(scenario)) {
        const e = r.exercise
        assert(e.exact && e.steps===60 && e.framesMs.n===60 && e.keyboardMs>0 && e.settleMs>0)
        assert(e.blankFrames===0 && e.holeFrames===0 && e.drift<=1 && e.panned && e.next)
        assert(e.final.stale===0 && e.final.gap<=1 && e.peakCacheBytes<=256*1024**2)
        assert(r.savedPage===901 && !r.home.slots && !r.home.canvases && r.memoryStats.sampleCount>10)
        if (r.indexing) assert(r.indexAtOpen.same && r.indexAfterZoom.paused && !r.indexAfterClose.paused)
      }
    }
  }
}
verifyDesktop(candidate17,turns17)
const candidate18 = await report('windows-final-18')
verifyDesktop(candidate18,await report('windows-turns-18'))
assert.equal(candidate18.releases.B,(await report('release-rust-18')).programSha256)
assert.notEqual(candidate18.releases.B,desktop.releases.B)
const candidate19 = await report('windows-final-19')
verifyDesktop(candidate19,await report('windows-turns-19'))
assert.equal(candidate19.releases.B,(await report('release-rust-19')).programSha256)
assert.notEqual(candidate19.releases.B,desktop.releases.B)
const candidate20 = await report('windows-final-20')
const turns20 = await report('windows-turns-20')
const volume20 = await report('windows-volume-20')
const concurrent20 = await report('windows-volume-index-20')
const timeline20 = await report('windows-trace-20')
verifyDesktop({...candidate20,measurements:[...candidate20.measurements,...volume20.measurements,...concurrent20.measurements],
  summary:{...candidate20.summary,...volume20.summary,...concurrent20.summary}},turns20)
assert.equal(candidate20.releases.B,(await report('release-rust-20')).programSha256)
assert.notEqual(candidate20.releases.B,desktop.releases.B)
const priorTable = await readFile(new URL('windows-tables-20.md',docs),'utf8')
assert.equal(priorTable.replaceAll('\r\n','\n').replaceAll('-20.json)','.json)'),
  windowsTables(candidate20,volume20,turns20,concurrent20,timeline20))
const turns21 = await report('windows-turns-21')
const volume21 = await report('windows-volume-21')
const concurrent21 = await report('windows-volume-index-21')
const timeline21 = await report('windows-trace-21')
verifyDesktop({...candidate21,measurements:[...candidate21.measurements,...volume21.measurements,...concurrent21.measurements],
  summary:{...candidate21.summary,...volume21.summary,...concurrent21.summary}},turns21)
assert.equal(candidate21.releases.B,(await report('release-rust-21')).programSha256)
assert.notEqual(candidate21.releases.B,desktop.releases.B)
const table21 = await readFile(new URL('windows-tables-21.md',docs),'utf8')
assert.equal(table21.replaceAll('\r\n','\n').replaceAll('-21.json)','.json)'),
  windowsTables(candidate21,volume21,turns21,concurrent21,timeline21))
const trial = await report('windows-scan-am')
const {variants:{A:unmodified,M:margin}} = await report('windows-scan-variants')
assert.deepEqual(trial.releases,{A:unmodified.exe,B:margin.exe})
for (const key of ['viewport','adapter','engine','transport']) assert.equal(unmodified[key],margin[key])
assert.notEqual(unmodified.scheduler,margin.scheduler)
assert.equal(trial.measurements.map(r=>r.variant).join(''),'ABBAABBA')
for (const r of trial.measurements) {
  assert(r.isolated && r.pass && r.uncoveredPx<=1 && r.scenario==='raw')
  assert(r.hash===fixture.get(r.sample).sha256 && r.bytes===35000682 && r.peakHeld<=8*1024**2)
  const {starts,ready,visible} = r.scanTiles
  assert(starts.length===9 && ready.length===9 && visible.at(-1).count===4)
  assert(starts[4]>=ready[3] && r.exact>=ready[3] && r.exact>=r.first)
}
verifyDesktop(desktop,turns)
const timeline = await report('windows-trace')
assert.deepEqual(timeline.releases,desktop.releases)
assert.deepEqual(timeline.environment,desktop.environment)
assert.equal(timeline.measurements.map(r=>r.variant).join(''),'ABBAABBA')
for (const r of timeline.measurements) {
  assert(r.scenario==='scrollTrace' && r.turns.mode==='scroll' && r.isolated && r.shutdowns[0].withinLimit)
  assert.equal(r.hash,fixture.get('transport/range-1200.pdf').sha256)
  const { scriptMs, directMs, frames, counts, overhead } = r.frameTrace
  assert(frames.length===240 && scriptMs.n===240 && directMs.n===240 && counts.FireAnimationFrame>=240)
  assert(overhead.peakBufferFraction>=0 && overhead.peakBufferFraction<1 && overhead.markTotalMs>=0)
  for (const [i,frame] of frames.entries()) {
    assert.equal(frame.frame,i+1)
    let last = 0, sum = 0
    for (const [a,b] of frame.spansUs) {
      assert(a>=last && b>a && b<=Math.round(frame.markerGapMs*1000))
      last = b
      sum += b-a
    }
    assert.equal(frame.scriptMs,sum/1000)
    assert(frame.scriptMs>=frame.directMs && frame.directMs>0)
  }
  for (const key of ['scriptMs','directMs','frameMs','markerGapMs']) {
    const values=frames.map(f=>f[key]).toSorted((a,b)=>a-b)
    assert.deepEqual(r.frameTrace[key],{n:240,p50:values[119],p95:values[227],max:values[239]})
  }
  if (r.variant==='B') assert(r.pass && scriptMs.p95<8 && r.turns.layoutMs.p95<8 && r.turns.peakSlots<=6)
}
const volume = await report('windows-volume')
const volumeIndex = await report('windows-volume-index')
for (const run of [desktop,turns,timeline,volume,volumeIndex]) {
  const {width,height,dpr} = desktop.environment
  for (const item of run.measurements) {
    assert.deepEqual(item.viewportAfter,[width,height,dpr])
    if (item.variant==='B' && ['rapid','repeat'].includes(item.scenario)) checkTurns(item.turns)
  }
}
for (const key of ['platform','cpu','rounds','environment','releases']) assert.deepEqual(volumeIndex[key],desktop[key])
assert.deepEqual(Object.keys(volumeIndex.summary),['volumeIndex'])
assert.equal(volumeIndex.measurements.length,8)
assert.equal(volumeIndex.backgroundSha256,fixture.get('extra/background-12000.pdf').sha256)
const table = await readFile(new URL('windows-tables.md',docs),'utf8')
const offline = await readFile(new URL('performance.html',docs),'utf8')
assert.equal(offline.replaceAll('\r\n','\n'),await reportPage(),'Stale offline comparison')
assert.equal(table.replaceAll('\r\n','\n'),windowsTables(desktop,volume,turns,volumeIndex,timeline),'Stale Windows table')
for (const r of [...desktop.measurements,...volume.measurements,...volumeIndex.measurements,
  ...turns.measurements,...timeline.measurements]) {
  assert.deepEqual(r.programs,[desktop.releases[r.variant]])
  if (r.variant==='B') {
    assert.equal(r.workerPreparation.owner,'local')
    assert(['starting','local'].includes(r.workerPreparation.initial))
  }
}
for (const key of ['platform','cpu','rounds','environment','releases']) assert.deepEqual(volume[key],desktop[key])
assert.deepEqual(Object.keys(volume.summary),['volume'])
assert.equal(volume.measurements.length,8)
const plates = fixture.get('extra/plates-1200.pdf')
assert(plates.pages===1200 && plates.bytes===551608801)
const plateCheck = await report('windows-plate')
assert(plateCheck.isolated && plateCheck.hash===plates.sha256 && plateCheck.version==='1.3.0')
assert(plateCheck.plate.page && plateCheck.plate.pixels===4096 && plateCheck.selectable>0)
assert.deepEqual(plateCheck.plate.levels,Array.from({length:16},(_,i)=>[i*17,i*17]))
assert(plateCheck.exact>0 && plateCheck.uncoveredPx<=1)
assert(plateCheck.shutdowns.length===1 && plateCheck.shutdowns[0].code===0 && plateCheck.shutdowns[0].withinLimit)
for (const r of volume.measurements) {
  assert(r.scenario==='volume' && r.sample===plates.path && r.hash===plates.sha256)
  // Only v1.3 emits the source event. The legacy protocol logs the GET body.
  if (r.variant==='B') assert(r.sourceBytes===plates.bytes && r.bytes<plates.bytes)
  else assert(r.bytes>=plates.bytes)
}
for (const r of volumeIndex.measurements) {
  assert(r.scenario==='volumeIndex' && r.indexing && r.indexAtStart.running && r.hash===plates.sha256)
  if (r.variant==='B') assert(r.sourceBytes===plates.bytes && r.bytes<plates.bytes)
  else assert(r.bytes>=plates.bytes)
}
verifyDesktop({...desktop,measurements:[...desktop.measurements,...volume.measurements,...volumeIndex.measurements],
  summary:{...desktop.summary,...volume.summary,...volumeIndex.summary}},turns)

function checkTurnExperiment(run,stages,baseline) {
  assert.equal(run.releases.A,baseline)
  assert.notEqual(run.releases.A,run.releases.B)
  assert(run.tuning && run.rounds>=2 && run.platform==='win32')
  assert.deepEqual(run.environment,candidate17.environment)
  assert.deepEqual(Object.keys(run.summary),stages)
  assert.equal(run.measurements.length,stages.length*4*run.rounds)
  for (const stage of stages) {
    const rows = run.measurements.filter(r=>r.scenario===stage)
    assert.equal(rows.map(r=>r.variant).join(''),'ABBA'.repeat(run.rounds))
    for (const r of rows) {
      const t=r.turns
      assert(r.pass && r.isolated && r.version==='1.3.0' && !r.openDeadlineMiss)
      assert(r.shutdowns.length===1 && r.shutdowns[0].withinLimit && r.shutdowns[0].code===0)
      assert.equal(r.hash,fixture.get('transport/range-1200.pdf').sha256)
      assert.equal(r.cpuRate ?? 1,stage.endsWith('Slow')?3:1)
      assert.equal(t.mode,stage.replace('Slow',''))
      assert(t.start===900 && t.final===1000 && r.savedPage===1000 && t.steps===100 && !t.lag)
      assert.equal(t.framesMs.n,t.mode==='rapid'?100:400)
      assert(t.settleMs>0 && t.gap<=1 && t.layoutMs.p95<8 && t.peakCacheBytes<=256*1024**2)
      assert(t.peakSlots===1 && t.currentBlank===t.blank && t.blank<=t.framesMs.n)
      assert(t.counts.measure>0 && t.counts['tile-ready']>0 && t.counts.selectable>0)
      assert(r.home.slots===0 && r.home.canvases===0 && r.memoryStats.sampleCount>10)
    }
  }
}
for (const name of ['b','d','bd']) {
  checkTurnExperiment(await report('windows-lab-'+name),
    ['rapid','rapidSlow','repeat','repeatSlow'],candidate17.releases.B)
}
const bg = await report('windows-lab-bg')
checkTurnExperiment(bg,['rapid','rapidSlow','repeat','repeatSlow'],(await report('windows-lab-b')).releases.B)
checkTurnExperiment(await report('windows-lab-bhg'),['repeat','repeatSlow'],bg.releases.B)
const shelf = await report('windows-lab-l')
assert.equal(shelf.releases.A,candidate17.releases.B)
assert.equal(shelf.measurements.map(m=>m.variant).join(''),'ABBAABBA')
for (const r of shelf.measurements) {
  assert(r.pass && r.isolated && r.shelf.scripts===1 && r.shelf.visible>=r.shelf.shell)
  assert(r.shelf.heap.usedSize>0 && r.exact>=r.first && r.first>0 && r.selectable>0)
  assert.equal(r.shelf.jsBytes,r.variant==='A'?824523:359392)
}
const green = await report('browser-revision-green')
assert.deepEqual(green.failures,[])
assert.equal(green.results.length,38)
assert.deepEqual(green.results.map(r=>r.name).sort(),red.results.concat(red.failures).map(r=>r.name).sort())
checkRevision(new Map(green.results.map(r=>[r.name,r])))

for (const [suffix,dpr] of [['1',1],['125',1.25],['15',1.5],['2',2]]) {
  const run = await report('directory-final-'+suffix)
  assert.equal(run.dpr,dpr)
  assert.deepEqual(run.failures,[])
  assert.equal(run.results.length,16)
  const tests = new Map(run.results.map(r=>[r.name,r]))
  const route = tests.get('directory-return')
  for (const action of [route.settings,route.reader]) {
    assert.deepEqual(action,{folder:'shelf-106',page:'3 / 3',offsets:[100]})
  }
  const refresh = tests.get('directory-clamp-and-late-reply')
  assert.deepEqual(refresh.offsets,[100,100,50,50])
  assert(refresh.rootPending)
}
assert.deepEqual((await report('directory-17')).failures.map(t=>t.name),
  ['directory-return','directory-clamp-and-late-reply','pending-root-replace'])
assert.deepEqual((await report('directory-interrupted')).failures.map(t=>t.name),
  ['directory-clamp-and-late-reply'])
for (const n of [204,2004]) {
  const run = await report('windows-catalog-'+n)
  const {catalog:c} = run
  assert(run.isolated && run.booksA===n-3 && run.booksB===3)
  assert(c.queued===n && c.firstVisible===100 && c.filesUnchanged===n)
  assert.deepEqual(c.before,{documents:n,pages:n})
  assert.deepEqual(c.sameNames,['A','B'])
  assert(c.openedFromLastPage && c.openedFromSearch && c.pagePreserved && c.zoom===1.1)
  assert.deepEqual(c.remaining,{documents:3,pages:3})
}
function checkUia(uia) {
  for (const name of ['page','title','previous','next']) assert.equal(uia[name],1)
  assert.equal(uia.pageRole,'ControlType.Group')
  assert.equal(uia.titleRole,'ControlType.Text')
  for (const key of ['previous','next']) {
    assert.equal(uia[key+'Role'],'ControlType.Button')
    assert.equal(uia[key+'Focusable'],true)
  }
}
checkUia((await report('windows-uia-17')).audit.uia)
const sourceSHA = (await report('windows-seam-v12-raw')).seams.sourceSha256
for (const image of ['scan','raw']) {
  for (const build of ['v12','17']) {
    const run=await report('windows-seam-'+build+'-'+image)
    assert(run.isolated && run.hash===fixture.get(run.sample).sha256)
    checkSeams(run,build==='v12')
  }
}
function checkSeams(run,legacy=false) {
  const s=run.seams
  assert(s.cropTop>0 && s.cropBottom+100<s.dockTop && s.cropBottom-s.cropTop===320)
  for (const view of [s.initial,s]) {
    assert(view.sources===4 && !view.uncovered && view.pixels===320*320)
    assert.equal(view.sourceSha256,sourceSHA)
  }
  assert(s.initial.differences>0 && s.initial.cropBottom>s.initial.dockTop)
  if (legacy) assert(s.differences>0 && s.edgeDifferences>0 && s.screenSha256!==sourceSHA)
  else assert(!s.differences && !s.edgeDifferences && s.screenSha256===sourceSHA)
}
const replayScan = await report('windows-review-raw-25')
assert.deepEqual(replayScan.environment,desktop.environment)
assert.deepEqual(replayScan.releases,desktop.releases)
assert.equal(replayScan.measurements.map(r=>r.variant).join(''),'ABBAABBA')
assert(replayScan.rounds===2 && !replayScan.tuning)
for (const r of replayScan.measurements) {
  assert.equal(r.scenario,'raw')
  assert.equal(r.hash,fixture.get('extra/raw-35mp.pdf').sha256)
  assert.deepEqual(r.programs,[desktop.releases[r.variant]])
  assert(r.isolated && r.pass && !r.openDeadlineMiss && r.exact>=r.first && r.first>0 && r.uncoveredPx<=1)
  assert(r.shutdowns.length===1 && r.shutdowns[0].withinLimit && r.shutdowns[0].code===0)
  assert.equal(r.bytes,35000682)
  assert.equal(r.protocolCount,r.variant==='A'?1:16)
  if (r.variant==='B') {
    assert(r.peakHeld<=8*1024**2 && r.transport.every(t=>t.status===206 && t.bytes<=8*1024**2))
    assert.deepEqual(r.scan,(await report('windows-raw')).scan)
  }
}
const scan = await report('windows-scan')
checkSeams(scan)
checkSeams(await report('windows-raw'))
assert(scan.scan.dark>0 && scan.scan.light>0)
assert.deepEqual((await report('windows-raw')).scan,scan.scan)
for (const r of desktop.measurements.filter(r=>r.scenario==='raw' && r.variant==='B')) {
  assert.deepEqual(r.scan,scan.scan)
  assert.equal(r.bytes,r.sourceBytes)
}
for (const name of ['scan','raw','poster','long']) {
  const run = await report('windows-'+name)
  assert(run.isolated && run.version==='1.3.0')
  assert.equal(run.hash,fixture.get(run.sample).sha256)
  assert(run.first>0 && run.exact>=run.first && run.uncoveredPx<=1)
}
for (const label of ['catalog-204','catalog-2004','standby','plate','scan','raw','poster',
  'long','deep','integration','upgrade','exercise','audit','natural-60','retention-60','plates-60']) {
  const prior = await report('windows-'+label+'-21')
  assert(prior.isolated && prior.shutdowns.length && prior.shutdowns.every(s=>s.withinLimit && s.code===0),label)
  assert.deepEqual(prior.programs,label==='upgrade' ?
    [candidate21.releases.A,candidate21.releases.B] : [candidate21.releases.B],label)
  const run = await report('windows-'+label)
  assert(run.isolated,label)
  assert.deepEqual(run.programs,label==='upgrade' ?
    [desktop.releases.A,desktop.releases.B] : [desktop.releases.B],label)
  assert(run.shutdowns.length>0 && run.shutdowns.every(s=>s.withinLimit && s.code===0),label)
}
const deep = await report('windows-deep')
assert.equal(deep.hash,fixture.get('extra/background-12000.pdf').sha256)
assert.equal(deep.mode,'continuous')
assert(deep.firstPages[0]===11750 && deep.firstPages.length<=5 && deep.savedPage===1)
assert.deepEqual(deep.home,{slots:0,canvases:0})
assert.deepEqual(deep.deep.map(p=>p.n),[11750,12000,1,6001,11999,12000,1])
for (const p of deep.deep) {
  assert(p.selected && p.visible>0 && !p.stale && p.gap<=1 && p.slots<=5)
  assert(Math.abs(p.width-2380)<=2 && Math.abs(p.height-3368)<=2)
}
const i1 = await report('windows-integration')
assert(i1.isolated && i1.restarted && i1.reloaded && i1.journey.noteCleared && i1.savedPage===1199)
assert(i1.yields>0 && i1.journey.indexWhileReading && i1.indexed===3 && i1.backgroundHits.pages===12000)
const up = await report('windows-upgrade')
assert(up.isolated && up.originalBackupUnchanged)
assert.deepEqual(up.afterUpgrade,up.before)
assert.deepEqual(up.afterRollback,{ page:901, bookmarks:[900,901], count:{documents:1,pages:1} })
const {audit,pauseReload,assets:embedded} = await report('windows-audit')
assert(embedded.count>=208 && embedded.bytes>5*1024*1024)
assert.match(embedded.manifestSha256,/^[a-f0-9]{64}$/)
assert.match(embedded.worker,/^assets\/pdf\.worker.*\.mjs$/)
assert.equal(embedded.groups['pdfjs/cmaps'],169)
assert.equal(embedded.groups['pdfjs/standard_fonts'],16)
assert.equal(embedded.groups['pdfjs/wasm'],15)
assert.equal(embedded.groups['pdfjs/iccs'],2)
assert.equal(Object.values(embedded.groups).reduce((a,b)=>a+b),embedded.count)
checkUia(audit.uia)
assert.deepEqual(pauseReload,{manual:true,held:true,pausedAfterResume:false})
assert.deepEqual(audit.ax,{page:1,title:1,previous:1,next:1,canvas:0})
assert(audit.keyboardPrevious && audit.keyboardNext===1 && audit.ink.outside===0 && audit.ink.ink>1000)
assert(audit.highlight.visible && audit.highlight.edgeError<=1)
assert(audit.highlight.pixels.luma90-audit.highlight.pixels.luma10>80)
assert.equal((await report('pause-before')).pauseReload.pausedAfterResume,true)
for (const [pages,second] of [[1300,0],[1500,132]]) {
  const q = await report('search-'+pages)
  assert(q.pages===pages && q.charsPerPage===3000 && q.rounds===5 && q.correctness==='passed')
  const [a,b] = q.results
  assert.equal(a.scans[0].reads,pages)
  assert.equal(b.scans[0].reads,pages)
  assert(b.scans[1].reads<=second)
  assert(b.scans.every(r=>r.estimatedBytes<=8*1024**2 && r.timingsMs.length===5))
}
const bench = await report('search-300')
const initialBench = await report('search-300-initial')
for (const field of ['pages','fixtureSha256','runnerSha256','generatorSha256','pairsPerRun']) {
  assert.equal(bench[field],initialBench[field])
}
assert(bench.pages===300 && bench.pairsPerRun===6)
const equivalence = await report('search-equivalence')
assert.equal(equivalence.fixtureSha256,bench.fixtureSha256)
assert.equal(equivalence.rows.length,12)
assert.deepEqual(equivalence.rows.map(r=>r.originPage),[1,157,300].flatMap(p=>Array(4).fill(p)))
assert.deepEqual(equivalence.sourceHashes,(await report('search-1300')).results.map(r=>r.sourceSHA256))
for (const [i,row] of equivalence.rows.entries()) {
  assert.equal(row.hits,[1136,1182,15,1136][i%4])
  assert.equal(row.cursorSteps,2*row.hits)
  if (i%4===3) assert.equal(row.sha256,equivalence.rows[i-3].sha256)
}
const hyphen = await report('hyphen-v')
assert.equal(hyphen.sourceHashes[1],equivalence.sourceHashes[1])
assert(hyphen.comparisons>=47350 && hyphen.corpus.pages===3000)
assert.equal(hyphen.corpus.hitPages,2812)
assert.equal(hyphen.corpus.repaired,183)
assert.equal(hyphen.corpus.oldSHA256,'fd14f4a42daf457b64baaf910e8c808506677cabba0240e4991d0f0a12562148')
assert.equal(hyphen.corpus.expectedSHA256,'c6f161c2527d81670f3780f51046f4e82e127d7d424b2d74fdd01f0db201230a')
assert.equal(hyphen.corpus.hitsSHA256,hyphen.corpus.expectedSHA256)
assert.equal(hyphen.sequence,'ABBA'.repeat(3))
for (const r of hyphen.runs) assert(r.baseline.timingsMs.length===6 && r.candidate.timingsMs.length===6)
assert.deepEqual(hyphen.snippets.map(r=>r.warmReads),[12000,60])
assert.equal(hyphen.snippets[0].fullSHA256,hyphen.snippets[1].fullSHA256)
for (const r of hyphen.snippets) assert(r.coldReads===12000 && r.hits===36000 && r.bytes<=8*1024**2)
const watcher = await report('watch-after')
const previousWatcher = await report('watch-before')
const currentInputs = async dir => (await readdir(new URL('../../'+dir+'/',docs),{recursive:true})).length
const sourceCount = await currentInputs('src')
const publicCount = await currentInputs('public')
const configDigest = createHash('sha256').update(await readFile(new URL('../../vite.config.ts',docs))).digest('hex')
assert.equal(watcher.configSha256,configDigest)
assert.equal(previousWatcher.configSha256,'4ddb3936642c992fe59b64d4cb6e8030951b31fb8c0b346b7f5fb3d350318cc3')
for (const sample of [previousWatcher,watcher]) {
  assert.equal(sample.missing,0)
  assert.equal(sample.sources,sourceCount)
  assert.equal(sample.public,publicCount)
  assert.equal(sample.quietMs,2000)
  assert(sample.watchers>0 && sample.samples>=2)
  assert(sample.firstCompleteMs>=sample.readyMs && sample.settledMs<=240000)
  assert(sample.settledMs>=sample.firstCompleteMs+sample.quietMs)
}
assert(watcher.public>0 && watcher.sources>0 && !watcher.scratch && !watcher.rustTarget)
assert.equal(watcher.public,previousWatcher.public)
assert.equal(watcher.sources,previousWatcher.sources)
assert(previousWatcher.scratch>0 && previousWatcher.watchers>watcher.watchers)
for (const [key,file] of [['runnerSha256','search'],['generatorSha256','gen-pdf']]) {
  const data = await readFile(new URL('../bench/'+file+'.mjs',import.meta.url))
  assert.equal(bench[key],createHash('sha256').update(data.toString('utf8').replaceAll('\r\n','\n')).digest('hex'))
}
assert(bench.observations.map(r=>r.variant).join('').match(/^(ABBA)+$/))
for (const run of bench.observations) assert.deepEqual(run.rows.map(q=>q.hits),[1136,1182,15])
const { cases:coverage } = await report('coverage')
assert.equal(coverage.at(-1).strips,512)
for (const c of coverage) assert(c.initialSplitMs.length===4 && c.hybridMs.length===4)
const zoom = await report('zoom-v13')
const baseline = await report('zoom-v12')
assert.deepEqual(zoom.fixture,baseline.fixture)
assert(zoom.budgetMiB===256 && baseline.budgetMiB===zoom.budgetMiB)
for (const prop of ['step','steps','completionsPerStep']) {
  assert.deepEqual(zoom.cases.map(r=>r[prop]),baseline.cases.map(r=>r[prop]))
}
assert.equal(zoom.cases.length,6)
assert.deepEqual(zoom.cases,(await report('zoom-v13-prior')).cases)
for (const item of zoom.cases) {
  assert(item.integrity && item.bounded && item.peak.rasterLevels<=2 && item.peak.accountedMiB<=256)
  assert(!item.peak.missingVisiblePixels && !item.settled.pending && !item.settled.missingFinalResolutionPixels)
}
for (const name of ['catalog-desktop','catalog-final','catalog-u']) {
 const catalog = await report('../'+name)
 assert.deepEqual(catalog.runs.map(r=>r.version),['before','after','after','before'])
 if (name==='catalog-u') {
   const previous = await report('../catalog-final')
   assert.equal(catalog.binarySHA256.before,previous.binarySHA256.before)
   assert.equal(catalog.testSHA256,previous.testSHA256)
 }
 for (const run of [...catalog.runs,catalog.separateAfterProfile]) {
  // The historical runner exits 101 only after writing both partial-result
  // cases. Verify the specific baseline defect, not just a nonzero exit.
  assert.equal(run.exit,run.version==='before'?101:0)
  assert.equal(run.cases.length,2)
  for (const c of run.cases) {
    assert.equal(c.count_documents,200)
    assert.equal(c.count_pages,c.case==='common'?20000:100000)
    if (run.version==='before') {
      assert.equal(c.version,'1.2.0')
      assert.equal(c.reachable_documents,c.case==='common'?50:13)
      continue
    }
    assert.equal(c.version,'1.3.0')
    assert(c.document_order_exact && c.per_book_counts_and_order_exact && c.reachable_documents===200)
    assert(c.first_page_hits===60 && c.result_documents===200)
    if (c.profile) assert(c.profile.every(t=>t.raw_rows<=60 && t.documents===200))
  }
 }
}
const imports = await report('../catalog-desktop-import')
assert.equal(imports.passed,3)
assert.deepEqual(imports.imports.map(i=>i.commonmark),[204,2004])
for (const x of imports.imports) assert(x.opened && x.resume && x.queue_a===x.books_a && x.remaining===3)
const { records:restored } = await report('index-restore')
assert.deepEqual(restored.map(r=>[r.case,r.fromSchema,r.toSchema]),[
  ['transition',2,1],['changes',3,1],['damaged',3,1],
])
for (const r of restored) assert(r.sameInputHashes && r.refusedOverwrite && r.sameOutputHashes)
assert(restored[2].report.repairedFtsRows===1 && restored[2].report.removedFtsRows===2)
const packaged = await report('windows-package')
assert.equal(packaged.version,'1.3.0')
assert.equal(packaged.baseline,desktop.releases.A)
assert.equal(packaged.files['legere.exe'].sha256,desktop.releases.B)
assert.equal(packaged.files['restore_v12.exe'].sha256,(await report('index-restore')).executableSha256)
assert.deepEqual(Object.keys(packaged.files).sort(),[
  'legere.exe','restore_v12.exe','Legere_1.3.0_x64_en-US.msi','Legere_1.3.0_x64-setup.exe','index-rollback.md','WINDOWS.txt',
].sort())
for (const f of [...Object.values(packaged.files),packaged.archive]) {
  assert(f.bytes>0 && /^[0-9a-f]{64}$/.test(f.sha256))
}
for (const [type,kind] of [['msi','MSI'],['nsis','NSS']]) {
  const payload = packaged.payloads[type]
  assert.deepEqual(packaged.tests[type+'Audit'].assets,embedded)
  assert(payload.kind===kind && payload.offset>0 && payload.offset===packaged.payloads.msi.offset)
  assert.equal(payload.standaloneSha256,desktop.releases.B)
  assert.equal(payload.checkedBytes,packaged.files['legere.exe'].bytes)
  assert(payload.payloadSha256!==payload.standaloneSha256 && /^[0-9a-f]{64}$/.test(payload.payloadSha256))
  const { audit:a } = packaged.tests[type+'Audit']
  for (const journey of ['Audit','Reading']) {
    assert.deepEqual(packaged.tests[type+journey].programs,[payload.payloadSha256])
  }
  assert.deepEqual(a.ax,audit.ax)
  assert(a.highlight.visible && a.highlight.edgeError<=1 && a.ink.ink>1000 && a.ink.outside===0 && a.keyboardPrevious)
  const reading = packaged.tests[type+'Reading']
  assert(reading.restarted && reading.reloaded && reading.savedPage===1199 && reading.indexed===3)
  assert(reading.journey.indexWhileReading && reading.journey.noteCleared && reading.backgroundHits.pages===12000)
}
assert.equal(Object.keys(packaged.tests).length,6)
for (const [name,run] of Object.entries(packaged.tests)) {
  assert(run.isolated && run.hash===i1.hash)
  assert.equal(run.version,name==='roundTrip'?'1.2.0':'1.3.0')
  assert.equal(run.shutdowns.length,name==='roundTrip'?3:name.endsWith('Reading')?2:1)
  assert(run.shutdowns.every(s=>s.withinLimit && s.code===0))
}
const { standaloneIndex,roundTrip } = packaged.tests
assert.deepEqual(standaloneIndex.programs,[desktop.releases.B])
assert.deepEqual(roundTrip.programs,[desktop.releases.A,desktop.releases.B])
assert(standaloneIndex.exercise.exact && !standaloneIndex.exercise.blankFrames && !standaloneIndex.exercise.holeFrames)
assert(standaloneIndex.indexAfterZoom.paused && !standaloneIndex.indexAfterClose.paused && standaloneIndex.savedPage===901)
assert(roundTrip.originalBackupUnchanged)
assert.deepEqual(roundTrip.before,up.before)
assert.deepEqual(roundTrip.afterUpgrade,up.afterUpgrade)
assert.deepEqual(roundTrip.afterRollback,up.afterRollback)
const clean = await report('clean-release')
assert.equal(clean.steps.releaseInputs,0)
assert.deepEqual(clean.releaseInputs,await releaseInputs(fileURLToPath(new URL('../../',docs))))
for (const name of ['WINDOWS.txt','index-rollback.md']) {
  assert.deepEqual(clean.releaseInputs.documents[name],packaged.files[name])
}
assert.equal(clean.browserInputsSha256,checks.inputsSha256)
assert.equal(clean.source,driverLines.source)
const binaries = await report('build-diff-25')
assert.deepEqual(Object.keys(binaries).sort(),['legere.exe','restore_v12.exe'])
for (const [file,field,codeBytes,readOnlyDiff] of [
  ['legere.exe','programSha256',12360192,2153],['restore_v12.exe','restoreSha256',2135040,22],
]) {
  const {whole,headers,sections,timestamps} = binaries[file]
  assert.equal(whole.packaged,release[field])
  assert.equal(whole.packaged,packaged.files[file].sha256)
  assert.equal(whole.rebuilt,clean.rust[field])
  assert.equal(whole.bytes,packaged.files[file].bytes)
  assert.equal(headers.differentBytes,2)
  assert.equal(timestamps.length,2)
  assert(timestamps.every(Number.isSafeInteger) && timestamps[0]<timestamps[1])
  const parts = [headers,...Object.values(sections)]
  for (const field of ['bytes','differentBytes']) {
    assert.equal(whole[field],parts.reduce((sum,p)=>sum+p[field],0))
  }
  for (const part of [...parts,whole]) {
    assert.match(part.packaged,/^[a-f0-9]{64}$/)
    assert.match(part.rebuilt,/^[a-f0-9]{64}$/)
    assert.equal(part.packaged===part.rebuilt,part.differentBytes===0)
  }
  assert.equal(sections['.text'].bytes,codeBytes)
  assert.equal(sections['.rdata'].differentBytes,readOnlyDiff)
  for (const [name,part] of Object.entries(sections)) {
    if (name!=='.rdata') assert.equal(part.differentBytes,0)
  }
}
for (const hash of [clean.source,clean.sourceTree]) assert.match(hash,/^[0-9a-f]{40}$/)
assert(clean.frontend>=332 && clean.offline)
assert.equal(clean.rust.build,'release --locked --offline --features custom-protocol')
assert.equal(clean.rust.build,release.build)
for (const step of ['archive','extract','inputs','dependencies','check-contracts','check-theme','typecheck','test','build',
  'deadline','timeline','turns','assets','watch','integrity','fixtures','program','restore','paths','regular','special','rust','reading','upgrade']) {
  assert.equal(clean.steps[step],0,step)
}
assert.equal(clean.baseline,desktop.releases.A)
assert.deepEqual(clean.integration.programs,[clean.rust.programSha256])
assert.deepEqual(clean.integration.assets,embedded)
assert.deepEqual(clean.upgrade.programs,[clean.baseline,clean.rust.programSha256])
for (const [name,hash] of [['pnpm-lock.yaml',clean.pnpmLock],['src-tauri/Cargo.lock',clean.cargoLock]]) {
  const bytes = await readFile(new URL('../../'+name,docs))
  assert.equal(createHash('sha256').update(bytes).digest('hex'),hash)
}
assert(clean.rust.main.passed===release.main.passed && clean.rust.ignored.passed===release.ignored.passed)
assert.deepEqual(clean.rust.main.tests,release.main.tests)
assert.deepEqual(clean.rust.realPdf,release.realPdf)
assert.deepEqual(clean.rust.imports.map(r=>[r.commonmark,r.remaining]),[[204,3],[2004,3]])
assert.deepEqual(clean.rust.index.map(r=>r.fixtureSha256),release.index.map(r=>r.fixtureSha256))
assert(clean.integration.isolated && clean.integration.restarted && clean.integration.page===i1.savedPage)
assert.deepEqual(clean.integration.hits,i1.backgroundHits)
assert.equal(clean.integration.indexed,i1.indexed)
assert(clean.upgrade.isolated && clean.upgrade.originalBackupUnchanged)
assert.deepEqual(clean.upgrade.before,up.before)
assert.deepEqual(clean.upgrade.after,up.afterUpgrade)
assert.deepEqual(clean.upgrade.rollback,up.afterRollback)
for (const x of [clean.integration,clean.upgrade]) {
  assert(x.shutdowns.length>=2 && x.shutdowns.every(s=>s.withinLimit && !s.code))
}
const gateSample = await readFile(new URL('../../src-tauri/assets/sample.pdf',docs))
for (const name of ['index-gates','index-gates-25']) {
  const gates = await report(name)
  assert.equal(gates.A,kit.revision)
  assert.equal(gates.B,release.version)
  assert.equal(gates.build,'release')
  assert.equal(gates.sampleSHA256,createHash('sha256').update(gateSample).digest('hex'))
  assert.equal(gates.records.map(r=>r.version).join(''),'ABBA'.repeat(3))
  for (const run of gates.records) {
    assert.deepEqual(run.samples.map(s=>s.stage),['extract','batch'])
    for (const s of run.samples) {
      assert.equal(s.timeoutMs,2000)
      const all = [...s.before,...s.after]
      assert.deepEqual(all.map(row=>row[0]).sort(),['progress','save','search','url'])
      if (run.version==='A') {
        assert(!s.before.length && s.after.length===4)
      } else {
        assert.equal(s.before.length,s.stage==='batch'?3:4)
        assert(all.every(row=>row[2]))
        assert.deepEqual(s.after.map(row=>row[0]),s.stage==='batch'?['save']:[])
      }
    }
  }
}
console.log({ files, browserChecks:totals, desktopRuns:[desktop,volume,turns,timeline,volumeIndex]
    .reduce((n,r)=>n+r.measurements.length,0),
  release:desktop.releases.B, archive:packaged.archive.sha256, cleanSource:clean.source })
