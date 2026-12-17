import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Never reuse an existing profile. Require both the new profile's ephemeral
// port file and the unique blank-page token from our own fixture server.
async function ownPage(profile, start) {
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
    const port = Number(file.split('\n')[0])
    if (Number.isInteger(port) && port > 0 && port < 65536) {
      const rsp = await fetch('http://127.0.0.1:' + port + '/json/list', {
        redirect: 'error', signal: AbortSignal.timeout(1500),
      }).catch(() => null)
      if (rsp?.ok) {
        const target = (await rsp.json()).find(item => item.type === 'page' && item.url === start)
        if (target && /^[a-f0-9]+$/i.test(target.id)) {
          return 'ws://127.0.0.1:' + port + '/devtools/page/' + target.id
        }
      }
    }
    await delay(60)
  }
  throw Error('Failed to locate the experiment page in its own fresh profile')
}

export async function attachCpu(profile, start, destination, rate) {
  if (![1, 3].includes(rate)) throw Error('Invalid CPU rate')
  const socket = new WebSocket(await ownPage(profile, start))
  const open = Promise.withResolvers()
  const pending = new Map()
  let seq = 0
  const timeout = setTimeout(() => open.reject(Error('Page debugger timeout')), 8000)
  function disconnect() {
    const e = Error('Page debugger disconnected')
    open.reject(e)
    for (const task of pending.values()) task.reject(e)
  }
  function command(method, params) {
    const id = ++seq
    const task = Promise.withResolvers()
    pending.set(id, task)
    const timer = setTimeout(() => task.reject(Error(method + ' timed out')), 8000)
    socket.send(JSON.stringify({ id, method, params }))
    return task.promise.finally(() => { pending.delete(id); clearTimeout(timer) })
  }
  socket.onmessage = event => {
    const msg = JSON.parse(event.data)
    const task = pending.get(msg.id)
    if (task) msg.error ? task.reject(Error(msg.error.message)) : task.resolve(msg.result)
  }
  socket.onerror = disconnect
  socket.onclose = disconnect
  socket.onopen = () => open.resolve()
  try {
    await open.promise
    await command('Emulation.setCPUThrottlingRate', { rate })
    const nav = await command('Page.navigate', { url: destination })
    if (nav.errorText) throw Error(nav.errorText)
    return socket
  } catch (err) {
    socket.close()
    throw err
  } finally {
    clearTimeout(timeout)
  }
}
