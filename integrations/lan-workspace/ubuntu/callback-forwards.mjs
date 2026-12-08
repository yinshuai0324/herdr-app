import { spawn } from 'node:child_process'
import { open, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)

// A single worker follows each running instance, including across desktop window closes.
export function startCallbackForwards(directory) {
  const child = spawn('/usr/bin/lockf', ['-k', '-s', '-t', '3', join(directory, 'callback-forwards.lock'),
    process.execPath, script, directory], { stdio: 'ignore', detached: true })
  child.on('error', error => console.error('无法启动授权端口转发：' + error.message))
  child.unref()
}

function loopback(address) {
  const match = /^(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(address)
  if (!match) return
  const port = Number(match[2])
  if (port >= 1024 && port <= 65535) return { host: match[1] === '[::1]' ? '::1' : match[1], port }
}

function bridge(socket, config, address) {
  // Open a channel only for a real browser connection. A probe could consume a one-shot callback.
  const ssh = spawn('/usr/bin/ssh', ['-F', config, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3',
    '-W', address, 'lima-ubuntu'], { stdio: ['pipe', 'pipe', 'ignore'] })
  ssh.on('error', () => socket.destroy())
  ssh.stdin.on('error', () => {}) // The guest can finish the request and close its input first.
  socket.on('error', () => socket.destroy())
  socket.on('close', () => ssh.kill())
  socket.pipe(ssh.stdin)
  ssh.stdout.pipe(socket)
}

// Follow Lima's selected routes so ignored ports and other interfaces stay under Lima's control.
// Only bind a fallback if the native forward failed to acquire the host port.
export function callbackForwards(config) {
  const routes = new Map()
  function clear() {
    for (const route of routes.values()) route.server?.close()
    routes.clear()
  }
  return {
    clear,
    event(forward) {
      if (forward?.protocol !== 'tcp') return
      const local = loopback(forward.hostAddr)
      const guest = loopback(forward.guestAddr)
      if (!local || !guest || local.port !== guest.port) return
      const key = forward.hostAddr + '/' + forward.guestAddr
      const route = routes.get(key)
      if (forward.type === 'forwarding' && !route) {
        routes.set(key, { local, address: forward.guestAddr, newRoute: true })
      } else if (forward.type === 'stopping' && route) {
        route.server?.close()
        routes.delete(key)
      }
    },
    retry() {
      for (const [key, route] of routes) {
        if (route.server) continue
        // Lima announces a route just before it starts its own listener. Give it the first attempt.
        if (route.newRoute) { route.newRoute = false; continue }
        const server = createServer({ allowHalfOpen: true }, socket => bridge(socket, config, route.address))
        route.server = server
        server.once('error', () => { route.server = undefined })
        server.listen({ ...route.local, exclusive: true }, () => {
          if (routes.get(key) !== route) server.close()
        })
      }
    },
  }
}

export async function watchCallbackForwards(directory) {
  const pidPath = join(directory, 'ha.pid')
  const pid = Number((await readFile(pidPath, 'utf8')).trim())
  if (!Number.isSafeInteger(pid) || pid < 2) return
  const path = join(directory, 'ha.stdout.log')
  const routes = callbackForwards(join(directory, 'ssh.config'))
  const buffer = Buffer.alloc(64 * 1024)
  let file, inode, offset = 0, remainder = ''
  try {
    while (Number(await readFile(pidPath, 'utf8')) === pid) {
      process.kill(pid, 0)
      const info = await stat(path)
      if (info.ino !== inode || info.size < offset) {
        await file?.close()
        file = await open(path)
        inode = (await file.stat()).ino
        offset = 0
        remainder = ''
        routes.clear()
      }
      // Replay through the current end before binding anything: completed authorizations stay closed.
      while (offset < info.size) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
        if (!bytesRead) break
        offset += bytesRead
        const lines = (remainder + buffer.toString('utf8', 0, bytesRead)).split('\n')
        remainder = lines.pop()
        for (const line of lines) {
          if (!line.includes('"portForward"')) continue
          try { routes.event(JSON.parse(line).status?.portForward) } catch { /* Incomplete Lima event. */ }
        }
      }
      routes.retry()
      await delay(1500)
    }
  } finally {
    routes.clear()
    await file?.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  watchCallbackForwards(process.argv[2]).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ESRCH') {
      console.error(error.message)
      process.exitCode = 1
    }
  })
}
