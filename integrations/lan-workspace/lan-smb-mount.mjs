import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createConnection } from 'node:net'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { quoteShell, smbGitConfigPath } from './shell.mjs'
import { buildSmbServer } from './build-smb-server.mjs'
import { runRemote } from './ssh.mjs'

const loopback = '127.0.0.1'

function privateRoot(root, path) {
  return `root=${quoteShell(root)}
path=${quoteShell(path)}
test -d "$root" && test ! -L "$root" &&
  test "$(/usr/bin/stat -f '%u:%Lp' "$root")" = "$(/usr/bin/id -u):700" || exit 49
test ! -L "$path" || exit 49`
}

function deviceCheck() {
  return `project_device=$(/usr/bin/stat -f '%d' "$path")
parent_device=$(/usr/bin/stat -f '%d' "$root")`
}

export class LanSmbMount {
  #username = `herdr${randomBytes(8).toString('hex')}`
  #password = randomBytes(24).toString('hex')
  #root = `/private/tmp/herdr-smb.${randomBytes(16).toString('hex')}`
  #child
  #localPort
  #remotePort = 0
  #connection
  #sockets = new Set()

  constructor(directory, executable, saved) {
    if (saved) {
      if (!/^herdr[a-f0-9]{16}$/.test(saved.username) || !/^[a-f0-9]{48}$/.test(saved.password) ||
          !/^\/private\/tmp\/herdr-smb\.[a-f0-9]{32}$/.test(saved.root) ||
          !Number.isInteger(saved.port) || saved.port < 1 || saved.port > 65535) {
        throw new Error('远端共享目录记录无效。')
      }
      this.#username = saved.username
      this.#password = saved.password
      this.#root = saved.root
      this.#remotePort = saved.port
    }
    this.directory = directory
    this.executable = executable
    this.path = `${this.#root}/${basename(directory)}`
  }

  record() {
    return { username: this.#username, password: this.#password, root: this.#root, port: this.#remotePort }
  }

  async connect(client, signal, onLost) {
    const connection = { client, onLost }
    this.#connection = connection
    const localPort = this.#localPort ?? await this.#startServer()
    signal.throwIfAborted()
    // Keep the same SMB endpoint and credentials across SSH transports. This
    // lets macOS reconnect the existing VFS mount without changing a process's cwd.
    const port = await this.#forward(connection, localPort, signal)
    const listening = await runRemote(client,
      `/usr/sbin/netstat -an -p tcp | /usr/bin/awk '$6 == "LISTEN" && $4 ~ /\\.${port}$/ { print $4 }'`,
      { signal })
    if (listening.code !== 0 || listening.stdout !== `${loopback}.${port}`) {
      throw new Error('远端 SSH 无法将 SMB 转发限制在回环地址。')
    }
    await this.#mount(client, port, signal)
  }

  async #startServer() {
    const executable = this.executable ?? await buildSmbServer().catch(() => {
      throw new Error('无法构建本机 SMB 服务。')
    })
    return new Promise((resolve, reject) => {
      const child = spawn(executable, [this.directory, this.#username], { stdio: ['pipe', 'pipe', 'ignore'] })
      this.#child = child
      const lines = createInterface({ input: child.stdout })
      const error = () => new Error('本机 SMB 服务已断开。')
      const timeout = setTimeout(() => {
        child.kill()
        reject(error())
      }, 5_000)
      const ended = () => {
        clearTimeout(timeout)
        if (this.#child !== child) return
        this.#child = undefined
        const wasReady = this.#localPort !== undefined
        this.#localPort = undefined
        if (wasReady) this.#connection?.onLost(error())
        else reject(error())
      }
      child.once('error', ended)
      child.once('exit', ended)
      child.stdin.on('error', () => {})
      lines.on('line', line => {
        const match = /^port (\d+)$/.exec(line)
        if (!this.#localPort && match && Number(match[1]) > 0 && Number(match[1]) <= 65535) {
          this.#localPort = Number(match[1])
          clearTimeout(timeout)
          resolve(this.#localPort)
        }
      })
      child.stdin.write(`${this.#password}\n`)
    })
  }

  #forward(connection, localPort, signal) {
    const { client } = connection
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const finish = (error, port) => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', stop)
        if (error) reject(error)
        else resolve(port)
      }
      const stop = () => finish(signal.reason)
      const timeout = setTimeout(() => finish(new Error('等待 SMB 转发超时。')), 10_000)
      signal.addEventListener('abort', stop, { once: true })
      client.forwardIn(loopback, this.#remotePort, (error, port) => {
        if (signal.aborted || this.#connection !== connection) return finish(signal.reason ?? new Error('SSH 连接已关闭。'))
        if (error || !Number.isInteger(port) || port < 1 || port > 65535 ||
            (this.#remotePort !== 0 && port !== this.#remotePort)) {
          return finish(new Error('远端 SSH 无法建立 SMB 转发。'))
        }
        this.#remotePort = port
        connection.accept = (details, accept, rejectConnection) => {
          if (details.destIP !== loopback || details.destPort !== port || signal.aborted) {
            rejectConnection()
            return
          }
          const channel = accept()
          const socket = createConnection({ host: loopback, port: localPort })
          this.#sockets.add(socket)
          channel.on('error', () => socket.destroy())
          channel.once('close', () => socket.destroy())
          socket.on('error', () => channel.destroy())
          socket.once('close', () => {
            this.#sockets.delete(socket)
            channel.destroy()
          })
          channel.pipe(socket).pipe(channel)
        }
        client.on('tcp connection', connection.accept)
        finish(null, port)
      })
    })
  }

  #mount(client, port, signal) {
    const script = `set -eu
umask 077
test -x /sbin/mount_smbfs || exit 48
root=${quoteShell(this.#root)}
if [ ! -d "$root" ]; then /bin/mkdir -m 700 "$root"; fi
${privateRoot(this.#root, this.path)}
git_config=${quoteShell(smbGitConfigPath(this.path))}
if [ ! -f "$git_config" ]; then
  tmp=$(/usr/bin/mktemp "$root/.git-config.XXXXXXXX")
  printf '%s\\n' '[core]' '  fileMode = false' > "$tmp" && /bin/mv -f "$tmp" "$git_config"
fi
if [ ! -d "$path" ]; then /bin/mkdir "$path"; fi
${deviceCheck()}
if [ "$project_device" = "$parent_device" ]; then
  LC_ALL=C /sbin/mount_smbfs -o nobrowse,soft,forcenewsession "//${this.#username}@${loopback}:${port}/project" "$path"
fi
printf '\\nHERDR_SMB_READY\\n'`
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      let stream
      let output = ''
      let supplied = false
      let done = false
      const finish = error => {
        if (done) return
        done = true
        signal.removeEventListener('abort', stop)
        clearTimeout(timeout)
        if (error) {
          stream?.destroy()
          reject(error)
        } else {
          resolve()
        }
      }
      const stop = () => finish(signal.reason)
      const timeout = setTimeout(() => finish(new Error('等待共享目录挂载超时。')), 20_000)
      signal.addEventListener('abort', stop, { once: true })
      client.exec(`/bin/sh -c ${quoteShell(script)}`, { pty: { term: 'dumb', rows: 24, cols: 80 } }, (error, channel) => {
        if (done) return channel?.destroy()
        if (error) return finish(error)
        stream = channel
        channel.on('error', finish)
        channel.on('data', chunk => {
          output = (output + chunk).slice(-2048)
          if (/(?:^|\n)HERDR_SMB_READY\r?\n/.test(output)) {
            channel.end()
            finish()
          } else if (!supplied && /(?:^|\n)Password for 127\.0\.0\.1: *$/.test(output)) {
            supplied = true
            channel.write(`${this.#password}\n`)
          }
        })
        channel.stderr.resume()
        channel.once('close', code => {
          finish(new Error(code === 48 ? '远端 Mac 找不到 mount_smbfs。' : '远端 Mac 无法恢复共享目录挂载。'))
        })
      })
    })
  }

  async unmount(client) {
    const script = `set -eu
test -d ${quoteShell(this.#root)} || exit 0
${privateRoot(this.#root, this.path)}
if [ -d "$path" ]; then
  ${deviceCheck()}
  if [ "$project_device" != "$parent_device" ]; then
    /sbin/umount "$path" || /sbin/umount -f "$path"
  fi
  /bin/rmdir "$path"
fi
/bin/rm -f ${quoteShell(smbGitConfigPath(this.path))}
/bin/rmdir "$root"`
    await runRemote(client, `/bin/sh -c ${quoteShell(script)}`, { timeout: 6_000 })
  }

  disconnect() {
    const connection = this.#connection
    this.#connection = undefined
    if (connection?.accept) connection.client.off('tcp connection', connection.accept)
    for (const socket of this.#sockets) socket.destroy()
    this.#sockets.clear()
  }

  close() {
    this.disconnect()
    const child = this.#child
    this.#child = undefined
    this.#localPort = undefined
    child?.stdin.destroy()
    child?.kill()
  }
}
