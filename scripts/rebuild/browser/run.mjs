// Real Chromium, real production modules, new browser profile per run. No Tauri data.
import { build } from 'vite'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { rangeServer } from './transport-server.mjs'

const { values } = parseArgs({ options: {
  subject: { type: 'string', default: '.' },
  suite: { type: 'string', default: 'deep' },
  browser: { type: 'string' },
  dpr: { type: 'string', default: '1' },
  samples: { type: 'string', default: '.tmp/rebuild/browser-pdfs' },
} })
const here = dirname(fileURLToPath(import.meta.url))
if (!['1', '1.25', '1.5', '2'].includes(values.dpr)) throw Error('Choose --dpr 1, 1.25, 1.5 or 2')
const subject = resolve(values.subject)
const withStress = existsSync(join(values.samples, 'extra', 'background-12000.pdf'))
const suites = values.suite.split(',')
if (suites.includes('raw') && !['raw-35mp.pdf', 'scan-35mp.pdf'].every(n => existsSync(join(values.samples, 'extra', n)))) {
  throw Error('Generate both scan fixtures with --large-scan --extra')
}
if (!withStress && suites.some(s => s === 'stress' || s === 'frequent')) throw Error('Generate the stress fixture with --stress')
if (suites.includes('frequent') && suites.length !== 1) throw Error('Run --suite frequent alone for isolated heap measurements')
const executable = values.browser ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => existsSync(p))
if (!executable) throw Error('Pass --browser PATH to a local Chrome or Edge executable')
const { output } = await build({
  configFile: false, publicDir: false, logLevel: 'error',
  resolve: {
    alias: { '@subject': resolve(subject, 'src') },
    // The archived tree may have its own pnpm store. Sharing one React runtime
    // with the driver is required for hook dispatch and the Tauri event mock.
    dedupe: ['react', 'react-dom', '@tauri-apps/api', 'zustand', 'pdfjs-dist'],
  },
  esbuild: { jsx: 'automatic' },
  build: {
    target: 'es2022', write: false, cssCodeSplit: false,
    rollupOptions: { input: join(here, 'spec.jsx') },
  },
})
const files = new Map(output.map(f => ['/' + f.fileName, f.code ?? f.source]))
const entry = output.find(f => f.isEntry).fileName
const css = output.find(f => f.fileName.endsWith('.css')).fileName
const token = randomUUID()
const result = Promise.withResolvers()
const serveLarge = rangeServer(values.samples)
const mime = {
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.pdf': 'application/pdf', '.wasm': 'application/wasm',
}
const server = createServer(async (req, res) => {
  const path = req.url.split('?')[0]
  try {
    if (req.method === 'POST' && path === '/report/' + token) {
      let input = ''
      for await (const bytes of req) input += bytes
      result.resolve(JSON.parse(input))
      return res.end()
    }
    if (path === '/') {
      res.setHeader('Content-Type', 'text/html;charset=utf-8')
      return res.end(`<!DOCTYPE html><meta charset=utf-8><link rel=stylesheet href="/${css}">
        <div id="root" style="position:relative;width:1000px;height:640px"></div>
        <script type="module">import("/${entry}").catch(err =>
          fetch("/report/" + location.hash.slice(1), { method: "POST",
            body: JSON.stringify({ results: [], failures: [{ error: String(err) }] }) }))</script>`)
    }
    if (path.startsWith('/transport/')) return await serveLarge(req, res)
    let data = files.get(path)
    if (/^\/pdfjs\/[\w-]+\/[\w.-]+$/.test(path)) data = await readFile(join(subject, 'public', path))
    if (/^\/(reader|extra)\/[\w-]+\.pdf$/.test(path)) data = await readFile(join(values.samples, path))
    if (/^\/fixtures\/pdf\/[\w.-]+\.pdf$/.test(path)) data = await readFile(join(subject, path))
    if (data == null) return res.writeHead(404).end()
    res.setHeader('Content-Type', mime[extname(path)] ?? 'application/octet-stream')
    res.end(data)
  } catch (err) {
    res.writeHead(500).end()
    result.reject(err)
  }
})
const scratch = resolve('.tmp/rebuild/browser')
await mkdir(scratch, { recursive: true })
const profile = await mkdtemp(join(scratch, 'profile-'))
let proc
let timer
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = new URL('http://127.0.0.1:' + server.address().port)
  url.searchParams.set('suite', values.suite)
  if (withStress) url.searchParams.set('stress', '1')
  url.hash = token
  proc = spawn(executable, [
    '--headless', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--disable-extensions',
    ...(values.suite === 'frequent' ? ['--enable-precise-memory-info', '--js-flags=--expose-gc'] : []),
    '--window-size=1200,900', '--force-device-scale-factor=' + values.dpr, url.href,
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  proc.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-800) })
  proc.once('error', result.reject)
  proc.once('exit', code => result.reject(Error(`Browser exited (${code}): ${stderr}`)))
  timer = setTimeout(() => result.reject(Error('Browser timeout: ' + stderr)), 300_000)
  const report = await result.promise
  console.log(JSON.stringify(report, null, 2))
  if (report.failures?.length || !report.results?.length) process.exitCode = 1
} finally {
  clearTimeout(timer)
  server.close()
  server.closeAllConnections()
  if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
    const exited = once(proc, 'exit')
    proc.kill()
    await exited
  }
  proc?.stderr?.destroy()
  if (dirname(profile) !== scratch) throw Error('Unexpected browser profile path')
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
