// Node >=22.15, no npm dependencies. From the project root run
//   node scripts/rebuild/zoom-probe.mjs [path/to/legere] [--check]
// A synthetic page controls completion order. This measures the real scheduler's
// references and byte accounting, not PDF.js speed, actual canvas memory or RSS.
import { mock } from 'node:test';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const check = args.includes('--check');
const root = resolve(args.find(arg => arg !== '--check') ?? '.');
const source = pathToFileURL(resolve(root, 'src') + '/').href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('.ts') && /^\.{1,2}\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(specifier + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !url.endsWith('.ts')) return nextLoad(url, context);
    const code = readFileSync(new URL(url), 'utf8');
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(code, { mode: 'transform' }) };
  },
});

const { createRenderScheduler } = await import(new URL('render/scheduler.ts', source));
const { READER_PADDING } = await import(new URL('render/layout.ts', source));
const { DEFAULT_BUDGET } = await import(new URL('render/types.ts', source));
hooks.deregister();
const MiB = 1024 ** 2;
const geometry = { widthPt: 8000, heightPt: 9000, rotation: 0 };
const base = {
  mode: 'single', currentPage: 1, scale: 1, pixelRatio: 2, scrollTop: 4000, scrollLeft: 3000,
  viewportWidth: 1300, viewportHeight: 900, pageGeometries: [geometry],
};

// Independent coverage check. Slice the viewport at every clipped tile x edge,
// and merge vertical intervals in each strip. Positions use physical pixels.
function missingPixels(tiles, view) {
  const dpr = view.pixelRatio;
  const w = Math.ceil(geometry.widthPt * view.scale * dpr);
  const h = Math.ceil(geometry.heightPt * view.scale * dpr);
  const x0 = view.scrollLeft * dpr;
  const y0 = (view.scrollTop - READER_PADDING) * dpr;
  const x1 = x0 + view.viewportWidth * dpr;
  const y1 = y0 + view.viewportHeight * dpr;
  if (x0 < 0 || y0 < 0 || x1 > w || y1 > h) throw new Error('The synthetic viewport must fit in the page');
  const rects = tiles.map(({bounds: b}) => [
    Math.max(x0, Math.round(b.x * w)), Math.max(y0, Math.round(b.y * h)),
    Math.min(x1, Math.round((b.x + b.w) * w)), Math.min(y1, Math.round((b.y + b.h) * h)),
  ]).filter(([l, t, r, b]) => l < r && t < b).sort((a, b) => a[1] - b[1]);
  const xs = [...new Set([x0, x1, ...rects.flatMap(([l, , r]) => [l, r])])].sort((a, b) => a - b);
  let missing = 0;
  for (let i = 1; i < xs.length; i++) {
    let bottom = y0;
    const width = xs[i] - xs[i - 1];
    for (const [l, t, r, b] of rects) {
      if (l > xs[i - 1] || r < xs[i]) continue;
      missing += width * Math.max(0, t - bottom);
      bottom = Math.max(bottom, b);
    }
    missing += width * (y1 - bottom);
  }
  return missing;
}

async function run(step, completionsPerStep = 1, steps = 60) {
  let started = 0, canceled = 0, completed = 0, notifications = 0;
  const pending = new Set();
  const page = {
    pageNo: 1, geometry, dispose() {},
    render(req) {
      started++;
      const { promise, resolve, reject } = Promise.withResolvers();
      const complete = () => {
        if (!pending.delete(complete)) return;
        completed++;
        resolve({width:req.clipBox?.w, height:req.clipBox?.h});
      };
      pending.add(complete);
      return {promise, cancel() {
        if (!pending.delete(complete)) return;
        canceled++;
        reject(Object.assign(new Error('canceled'), {code:'E_CANCELED'}));
      }};
    },
  };
  const scheduler = createRenderScheduler();
  scheduler.setDocument({docId:7, pageCount:1, getPage: async () => page});
  const current = typeof scheduler.metrics === 'function';
  const notify = () => notifications++;
  const unsubscribe = current ? scheduler.subscribe(1, notify) : scheduler.subscribe(notify);
  const publish = view => {
    if (!current) return scheduler.setViewport(view);
    const { pageGeometries, ...frame } = view;
    const page = { pageNo:1, top:0, left:0, width:Math.round(geometry.widthPt * view.scale),
      height:Math.round(geometry.heightPt * view.scale), geometry };
    scheduler.setViewport({ ...frame, scrollTop:view.scrollTop - READER_PADDING, pages:[page], gesture:view !== base });
  };
  const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  async function finish() {
    for (let i = 0; i < 100 && pending.size; i++) {
      for (const complete of [...pending]) complete();
      await tick();
    }
    if (pending.size) throw new Error('Render queue never settled');
  }
  let view = base;
  const sample = () => {
    const state = scheduler.getPageState(1);
    const tiles = state?.tiles ?? [];
    const exact = tiles.filter(t => Math.abs(t.scale - view.scale) < 1e-9 && t.pixelRatio === view.pixelRatio);
    const lru = current ? { used: scheduler.metrics().bitmapBytes } : scheduler.bitmaps;
    if (!Number.isFinite(lru?.used)) throw new Error('Update the LRU accounting adapter for this source tree');
    return {
      scale:view.scale, state:state?.state, attachedTiles:tiles.length, rasterLevels:new Set(tiles.map(t => t.scale + '/' + t.pixelRatio)).size,
      accountedMiB:lru.used/MiB, started, canceled, completed, pending:pending.size, notifications,
      missingVisiblePixels:missingPixels(tiles, view), missingFinalResolutionPixels:missingPixels(exact, view),
    };
  };
  publish(view);
  await tick();
  await finish();
  const initial = sample();
  const peak = { rasterLevels:0, attachedTiles:0, accountedMiB:0, missingVisiblePixels:0 };
  let beforeSettle;
  for (let i = 1; i <= steps; i++) {
    mock.timers.tick(16);
    view = {...base, scale:base.scale + step * i};
    publish(view);
    await tick();
    for (const complete of [...pending].slice(0, completionsPerStep)) complete();
    await tick();
    beforeSettle = sample();
    for (const k of Object.keys(peak)) peak[k] = Math.max(peak[k], beforeSettle[k]);
  }
  mock.timers.tick(250);
  await tick();
  await finish();
  const settled = sample();
  const integrity = [initial, settled].every(s => s.state === 'ready' && s.pending === 0 &&
    s.missingFinalResolutionPixels === 0 && s.rasterLevels === 1 && s.started === s.completed + s.canceled);
  const bounded = peak.rasterLevels <= 2 && peak.accountedMiB <= DEFAULT_BUDGET.cacheBytes/MiB;
  unsubscribe();
  scheduler.dispose();
  return {step, steps, completionsPerStep, initial, peak, beforeSettle, settled, integrity, bounded};
}

// Reproducible 16 ms interval and post-gesture settle, same clock for A and B.
mock.timers.enable({apis:['setTimeout']});
const cases = [];
for (const [step, count] of [[0.002, 1], [0.001, 1], [-0.002, 1], [0.01, 1], [0.002, 0], [0.002, 3]]) {
  cases.push(await run(step, count));
}
mock.timers.reset();
console.log(JSON.stringify({
  node:process.version, fixture:base, budgetMiB:DEFAULT_BUDGET.cacheBytes/MiB,
  measurement:'Synthetic render completion. Scheduler LRU byte accounting, not process memory. Peaks sampled after each zoom step. Coverage checks page rectangles, not pixel colors.',
  cases,
}, null, 2));
if (cases.some(c => !c.integrity || (check && (!c.bounded || c.peak.missingVisiblePixels !== 0)))) process.exitCode = 1;
