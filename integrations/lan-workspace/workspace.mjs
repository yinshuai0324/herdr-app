import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { LanSmbMount } from './lan-smb-mount.mjs'
import { RemoteHcTerminal } from './remote-hc.mjs'
import { connectSsh, endpoint, runRemote } from './ssh.mjs'

const input = process.stdin
const output = process.stdout

async function projectDirectory(path) {
  if (!isAbsolute(path)) throw new Error('请选择本机项目目录。')
  const directory = await realpath(path)
  if (directory === '/' || !(await stat(directory)).isDirectory()) {
    throw new Error('请选择本机项目目录。')
  }
  return directory
}

function terminalSize() {
  return { cols: output.columns || 80, rows: output.rows || 24, term: 'xterm-256color' }
}

function openTerminal(client, command, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    client.exec(command, { pty: terminalSize() }, (error, channel) => {
      if (error) return reject(error)
      if (signal.aborted) {
        channel.destroy()
        return reject(signal.reason)
      }
      const resize = () => {
        const { cols, rows } = terminalSize()
        channel.setWindow(rows, cols, 0, 0)
      }
      const stop = () => channel.destroy()
      const raw = input.isRaw
      let settled = false
      const finish = error => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', stop)
        output.off('resize', resize)
        input.unpipe(channel)
        input.setRawMode(raw)
        input.pause()
        if (signal.aborted) reject(signal.reason)
        else if (error) reject(error)
        else resolve()
      }
      signal.addEventListener('abort', stop, { once: true })
      output.on('resize', resize)
      input.setRawMode(true)
      channel.pipe(output, { end: false })
      channel.stderr.pipe(process.stderr, { end: false })
      channel.on('error', finish)
      channel.once('close', () => finish())
      input.pipe(channel)
    })
  })
}

function connectionError(error) {
  return ['client-socket', 'client-timeout'].includes(error?.level) ||
    ['ECONNRESET', 'ECONNREFUSED', 'ENOTCONN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(error?.code) ||
    ['SSH 连接已关闭。', 'Not connected'].includes(error?.message)
}

function announce(message) {
  output.write(String(message).replace(/[\x00-\x1f\x7f]/g, '') + '\r\n')
}

export async function runWorkspace(config) {
  if (process.platform !== 'darwin' || !input.isTTY || !output.isTTY) {
    throw new Error('请在本机 Mac 的 Herdr 终端工作区启动。')
  }
  const controller = new AbortController()
  const signal = controller.signal
  const cancel = () => controller.abort(new Error('连接已取消。'))
  const directory = await projectDirectory(config.directory)
  const target = endpoint(config)
  const mount = new LanSmbMount(directory, config.smbServer)
  const terminal = new RemoteHcTerminal()
  let reconnecting = false
  let backoff = 1000
  for (const name of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.once(name, cancel)
  try {
    while (!signal.aborted) {
      const transport = new AbortController()
      const attempt = AbortSignal.any([signal, transport.signal])
      const lost = () => transport.abort(new Error('SSH 连接已断开。'))
      let client
      let finished = false
      try {
        announce(reconnecting ? `正在重连 ${target.username}@${target.host}…` : `连接 ${target.username}@${target.host}…`)
        client = await connectSsh(config, target, attempt)
        client.once('close', lost)
        const platform = await runRemote(client, '/usr/bin/uname -sm', { signal: attempt })
        const [os, architecture] = platform.stdout.split('\n').at(-1).split(/\s+/)
        if (platform.code !== 0 || os !== 'Darwin') throw new Error('共享目录工作区目前需要远端 Mac。')

        await mount.connect(client, attempt, error => transport.abort(error))
        const record = await terminal.open(client, architecture, mount.path, config.argv, attempt, announce)
        if (record.state === 'finished') {
          finished = true
          announce('远端终端已结束。')
          return record.exit_code ?? 0
        }
        announce(reconnecting ? '共享目录已恢复，正在接回原来的远端终端。' : '共享目录已挂载，正在打开远端终端。')
        backoff = 1000
        await openTerminal(client, terminal.attachCommand(), attempt)
        const last = await terminal.get(client, attempt)
        if (last?.state !== 'live') {
          finished = true
          return last?.exit_code ?? 0
        }
      } catch (error) {
        if (signal.aborted) return 130
        const retry = error?.code !== 'HC_TERMINAL_MISSING' && (
          transport.signal.aborted || connectionError(error) || (client && terminal.address)
        )
        if (!retry) {
          finished = true
          throw error
        }
        announce(error?.message ?? '连接暂不可用。')
      } finally {
        if (client && !transport.signal.aborted && (finished || signal.aborted)) {
          await terminal.remove(client, signal.aborted).catch(() => {})
          await mount.unmount(client).catch(() => {})
        }
        mount.disconnect()
        if (client) client.off('close', lost)
        client?.end()
      }
      reconnecting = true
      announce('等待网络恢复…')
      await delay(backoff, undefined, { signal }).catch(error => { if (!signal.aborted) throw error })
      backoff = Math.min(15_000, backoff * 2)
    }
    return 130
  } finally {
    mount.close()
    for (const name of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.off(name, cancel)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await runWorkspace(JSON.parse(process.argv[2]))
  } catch (error) {
    process.stderr.write(`\r\n${String(error.message ?? error).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')}\r\n`)
    process.exitCode = 1
  }
}
