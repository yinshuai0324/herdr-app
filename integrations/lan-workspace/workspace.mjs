import { execFile } from 'node:child_process'
import { access, realpath, rm, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { LanSmbMount } from './lan-smb-mount.mjs'
import { RemoteHcTerminal } from './remote-hc.mjs'
import { connectSsh, endpoint, runRemote } from './ssh.mjs'
import { forgetSession, liveSessions, projectKey, readSession, saveSession, sessionId, sessionStart } from './session-store.mjs'

const input = process.stdin
const output = process.stdout
const exec = promisify(execFile)

// Report over the local core, outside the remote PTY stream. Serialize
// changes so a delayed connect cannot take precedence over a disconnect.
function connectionLabel() {
  const terminal = process.env.HC_TERMINAL_ID
  let current = false
  let pending = Promise.resolve()
  return connected => {
    if (!/^t[0-9]+$/.test(terminal ?? '') || connected === current) return pending
    current = connected
    pending = pending.then(async () => {
      if (current !== connected) return
      const args = ['label', terminal, `duodian.lan.connected=${connected ? '1' : ''}`]
      const write = () => exec('hc', args, { timeout: 2500 }).then(() => true, () => false)
      if (await write()) return
      await delay(500)
      if (current === connected) await write()
    })
    return pending
  }
}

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

function openTerminal(client, command, signal, onAttach) {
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
      const stop = () => {
        channel.destroy()
        finish()
      }
      let settled = false
      const finish = error => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', stop)
        output.off('resize', resize)
        channel.off('data', onAttach)
        input.unpipe(channel)
        input.resume()
        channel.unpipe(output)
        channel.stderr.unpipe(process.stderr)
        if (signal.aborted) reject(signal.reason)
        else if (error) reject(error)
        else resolve()
      }
      signal.addEventListener('abort', stop, { once: true })
      output.on('resize', resize)
      channel.once('data', onAttach)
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

function connectionProgress() {
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  const erase = '\r\x1b[2K'
  let timer
  let label
  let frame = 0
  const paint = () => {
    const text = (output.columns || 80) >= 15 ? ' ' + label : ''
    output.write(erase + frames[frame++ % frames.length] + text)
  }
  return {
    show(text, leftRemoteTerminal = false) {
      label = text
      if (timer) return
      // Finish any synchronized draw and turn off reporting left by the old viewer.
      if (leftRemoteTerminal) output.write('\x1b[?2026l\x1b[?1000;1002;1003;1004;1005;1006;1015;1016;2004l\r\n')
      paint()
      timer = setInterval(paint, 120)
    },
    clear() {
      if (!timer) return
      clearInterval(timer)
      timer = undefined
      output.write(erase)
    },
  }
}

function stopFile(config, id) {
  return join(config.stateDir, 'close', id)
}

export async function discoverSessions(config, credentials) {
  const directory = await projectDirectory(config.directory)
  const project = await projectKey(directory)
  const signal = AbortSignal.timeout(20_000)
  const client = await connectSsh(config, endpoint(config), signal, () => {}, credentials)
  try {
    const live = await liveSessions(client, signal)
    const ids = live.filter(([key]) => key === project).map(([, id]) => id)
    const found = []
    for (let i = 0; i < ids.length; i += 8) {
      const records = await Promise.all(ids.slice(i, i + 8).map(async id => {
        const saved = await readSession(client, project, id, signal)
        return saved?.session
      }))
      found.push(...records.filter(Boolean))
    }
    const known = new Set([project])
    if (!found.length) {
      for (const path of config.otherDirectories ?? []) {
        const canonical = await realpath(path).catch(() => null)
        if (canonical) known.add(await projectKey(canonical))
      }
    }
    return { sessions: found, directory, project, directoryMismatch: !found.length && live.some(([key]) => !known.has(key)) }
  } finally {
    client.end()
  }
}

export async function runWorkspace(config) {
  if (process.platform !== 'darwin' || !input.isTTY || !output.isTTY) {
    throw new Error('请在本机 Mac 的 Herdr 终端工作区启动。')
  }
  const controller = new AbortController()
  const signal = controller.signal
  const cancel = () => controller.abort(new Error('连接已取消。'))
  // A restored viewer can start while the selected volume is absent.
  const directory = config.resume && config.project ? config.directory : await projectDirectory(config.directory)
  const target = endpoint(config)
  const session = config.session
  if (session && ![session.id, session.group, session.tab].every(sessionId)) throw new Error('终端会话标识无效。')
  const project = session ? await projectKey(directory) : null
  const mismatch = () => Object.assign(new Error('恢复失败，目录不一致。请在原来的 Mac 上选取原共享目录。'), { code: 'DIRECTORY_MISMATCH' })
  let mount
  let registered = false
  const terminal = new RemoteHcTerminal({ id: session?.id, resume: config.resume })
  const progress = connectionProgress()
  const setConnected = connectionLabel()
  const raw = input.isRaw
  let attached = false
  let prompting = false
  let leftRemoteTerminal = false
  let reconnecting = false
  let backoff = 1000
  const waitingInput = chunk => {
    if (!attached && !prompting && chunk.includes(3)) cancel()
  }
  const onPrompt = active => {
    prompting = active
    if (active) progress.clear()
  }
  const note = message => {
    progress.clear()
    announce(message)
  }
  for (const name of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(name, cancel)
  // Keep the PTY in raw mode through a disconnect. Stray mouse reports and
  // keystrokes during retry are consumed before attaching to the remote shell.
  input.setRawMode(true)
  input.on('data', waitingInput)
  input.resume()
  try {
    while (!signal.aborted) {
      const transport = new AbortController()
      const attempt = AbortSignal.any([signal, transport.signal])
      const lost = () => transport.abort(new Error('SSH 连接已断开。'))
      let client
      let finished = false
      let wrongDirectory = false
      try {
        const status = reconnecting ? '正在重连…' : '正在连接…'
        if (!reconnecting) progress.show(status)
        if ((config.project && project !== config.project) ||
            (await realpath(config.directory).catch(() => null)) !== directory) throw mismatch()
        client = await connectSsh(config, target, attempt, onPrompt)
        client.once('close', lost)
        progress.show(status)
        const platform = await runRemote(client, '/usr/bin/uname -sm', { signal: attempt })
        const [os, architecture] = platform.stdout.split('\n').at(-1).split(/\s+/)
        if (platform.code !== 0 || os !== 'Darwin') throw new Error('共享目录工作区目前需要远端 Mac。')

        if ((await realpath(config.directory).catch(() => null)) !== directory) throw mismatch()
        if (!mount) {
          const saved = session && await readSession(client, project, session.id, attempt)
          registered = Boolean(saved)
          if (config.resume && !saved) {
            throw Object.assign(new Error('远端原终端已不存在。'), { code: 'HC_TERMINAL_MISSING' })
          }
          mount = new LanSmbMount(directory, config.smbServer, saved?.mount)
        }
        await mount.connect(client, attempt, error => transport.abort(error))
        if (session && !registered) {
          try {
            await saveSession(client, project, session, mount.record(), attempt)
            registered = true
          } catch (error) {
            // If the save reached the remote host just before disconnecting, read it on retry.
            mount.close()
            mount = undefined
            throw error
          }
        }
        const startup = session ? sessionStart(project, session.id) : undefined
        const record = await terminal.open(client, architecture, mount.path, config.argv, attempt, note, startup)
        if (session && await access(stopFile(config, session.id)).then(() => true, () => false)) {
          cancel()
          return 130
        }
        if (record.state === 'finished') {
          finished = true
          note('远端终端已结束。')
          return record.exit_code ?? 0
        }
        backoff = 1000
        try {
          await openTerminal(client, terminal.attachCommand(), attempt, () => {
            attached = true
            leftRemoteTerminal = true
            progress.clear()
            void setConnected(true)
          })
        } finally {
          attached = false
          void setConnected(false)
        }
        const last = await terminal.get(client, attempt)
        if (last?.state !== 'live') {
          finished = true
          return last?.exit_code ?? 0
        }
      } catch (error) {
        if (signal.aborted) return 130
        wrongDirectory = error?.code === 'DIRECTORY_MISMATCH'
        const retry = wrongDirectory || error?.code !== 'HC_TERMINAL_MISSING' && (
          transport.signal.aborted || connectionError(error) || (client && (terminal.address || (config.resume && registered)))
        )
        if (!retry) throw error
      } finally {
        const ending = signal.aborted && (!session || await access(stopFile(config, session.id)).then(() => true, () => false))
        // A launcher exit detaches. Only an explicit terminal close sends hc kill.
        if (client && (finished || ending)) {
          try {
            await terminal.remove(client, ending)
            await mount?.unmount(client)
            if (session && registered) await forgetSession(client, project, session.id)
            if (ending && session) await rm(stopFile(config, session.id), { force: true })
          } catch {}
        }
        mount?.disconnect()
        if (client) client.off('close', lost)
        client?.end()
      }
      reconnecting = true
      if (signal.aborted) break
      progress.show(wrongDirectory ? '恢复失败，目录不一致。' : '正在重连…', leftRemoteTerminal)
      leftRemoteTerminal = false
      await delay(backoff, undefined, { signal }).catch(error => { if (!signal.aborted) throw error })
      backoff = Math.min(15_000, backoff * 2)
    }
    return 130
  } finally {
    progress.clear()
    input.off('data', waitingInput)
    input.setRawMode(raw)
    input.pause()
    mount?.close()
    await setConnected(false)
    for (const name of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.off(name, cancel)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === '--discover') {
      const chunks = []
      for await (const chunk of input) chunks.push(chunk)
      const { config, credentials } = JSON.parse(Buffer.concat(chunks))
      try {
        output.write(JSON.stringify(await discoverSessions(config, credentials ?? {})))
      } catch (error) {
        output.write(JSON.stringify({ error: error.message, fingerprint: error.fingerprint }))
      }
    } else {
      process.exitCode = await runWorkspace(JSON.parse(process.argv[2]))
    }
  } catch (error) {
    process.stderr.write(`\r\n${String(error.message ?? error).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')}\r\n`)
    process.exitCode = 1
  }
}
