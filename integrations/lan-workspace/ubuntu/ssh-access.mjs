import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { loginName } from './identity.mjs'

export const defaultSSHPort = 51007
const validPort = port => Number.isInteger(port) && port > 0 && port <= 65535
const conflict = 'SSH 别名 duodian-vm 与已有配置冲突，请用复制的完整命令连接。'
export const runningSSHPort = info =>
  info.status === 'Running' && info.sshAddress === '127.0.0.1' && validPort(info.sshLocalPort) ? info.sshLocalPort : null

// Lima's SSH config only matches its named host. For an IP target, pass the
// profile's identity and pinned host keys explicitly, including after a rebuild.
export function ipSSHConnection({ vmHome, username, port }) {
  const id = basename(vmHome)
  if (!/^[a-f0-9]{16}$/.test(id) || !validPort(port)) throw Error('虚拟机 SSH 连接信息无效。')
  const sshTarget = `${loginName(username)}@127.0.0.1`
  const root = `~/.duodian-vm/${id}`
  const sshCommand = [
    `ssh -p ${port} -i ${root}/_config/user`,
    `-o UserKnownHostsFile=${root}/ubuntu/ssh.known_hosts`,
    '-o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o ForwardAgent=no',
    sshTarget,
  ].join(' ')
  return { sshTarget, sshCommand }
}

function probe(port) {
  return new Promise((resolve, reject) => {
    const server = createServer(socket => socket.destroy())
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      const actual = server.address().port
      server.close(() => resolve(actual))
    })
  })
}

export async function availableSSHPort(preferred = defaultSSHPort) {
  try { return await probe(preferred) }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error
    return probe(0)
  }
}

// Old templates let Lima allocate a random port at each boot. Lima won't edit
// running instances, but reads per-home defaults again on the next start.
export async function pinExistingSSHPort({ ctl, instance, vmHome }) {
  const info = JSON.parse(await ctl('list', '--json', instance))
  const fixed = info.config.ssh?.localPort
  if (info.status === 'Stopped') {
    if (!fixed) {
      await ctl('edit', '--tty=false', '--ssh-port', String(await availableSSHPort()), instance)
    } else {
      try { await probe(fixed) }
      catch (error) {
        if (error.code !== 'EADDRINUSE') throw error
        throw Error(`虚拟机 SSH 端口 ${fixed} 已被占用，请释放端口后重试。`)
      }
    }
    return
  }
  const live = runningSSHPort(info)
  if (!live || fixed) return
  // Keep custom settings intact. If both files exist, defer to a stopped boot.
  for (const file of ['default.yaml', 'override.yaml']) {
    try {
      await writeFile(join(vmHome, '_config', file), `ssh:\n  localPort: ${live}\n`, { flag: 'wx', mode: 0o600 })
      return
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
}

async function readOptional(path) {
  try { return await readFile(path, 'utf8') }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error }
}

// Only the explicit Settings action appends to the user's SSH config. Login
// switches the included file for this installation, never the global config.
export function sshAlias({ vmHome, baseHome, username, port, home = homedir() }) {
  const id = basename(vmHome)
  const baseId = basename(baseHome)
  if (![id, baseId].every(value => /^[a-f0-9]{16}$/.test(value)) || !validPort(port)) throw Error('虚拟机 SSH 连接信息无效。')
  const config = join(home, '.ssh/config')
  const relative = `.duodian-vm/ssh-${baseId}.conf`
  const file = join(home, relative)
  const header = '# Managed by Duodian Terminal\n'
  const include = `Host duodian-vm\n  Include ~/${relative}\n`
  const options = `  HostName 127.0.0.1
  Port ${port}
  User ${loginName(username)}
  IdentityFile ~/.duodian-vm/${id}/_config/user
  IdentitiesOnly yes
  HostKeyAlias lima-ubuntu
  UserKnownHostsFile ~/.duodian-vm/${id}/ubuntu/ssh.known_hosts
  StrictHostKeyChecking yes
  ForwardAgent no
`
  const contents = header + options
  const contains = (text, block) => ('\n' + text).includes('\n' + block)
  // OpenSSH takes the first matching setting, including values from Host *
  // and Include. Check the proposed options before appending anything.
  function checkOptions(text) {
    const input = text + '\nHost duodian-vm\n' + options
    const { status, stdout } = spawnSync('/usr/bin/ssh', ['-G', '-F', '/dev/stdin', 'duodian-vm'],
      { input, encoding: 'utf8', timeout: 3000 })
    const lines = new Set(stdout?.split('\n'))
    if (status !== 0 || !lines.has('hostname 127.0.0.1') || !lines.has('user ' + username) ||
        !lines.has('port ' + port) || !lines.has('hostkeyalias lima-ubuntu') ||
        !lines.has('identitiesonly yes') || !lines.has('forwardagent no') ||
        !lines.has('stricthostkeychecking true') || /^(proxycommand|proxyjump) /m.test(stdout) ||
        ![...lines].some(line => line.startsWith('userknownhostsfile ') &&
          line.endsWith(`/.duodian-vm/${id}/ubuntu/ssh.known_hosts`))) {
      throw Error(conflict)
    }
  }
  async function refresh() {
    const current = await readOptional(file)
    if (!current.startsWith(header) || current === contents) return
    const tmp = file + '.' + randomUUID()
    try {
      await writeFile(tmp, contents, { mode: 0o600, flag: 'wx' })
      await rename(tmp, file)
    } finally { await rm(tmp, { force: true }) }
  }
  async function enabled() {
    const text = await readOptional(config)
    return contains(text, 'Host duodian-vm\n' + options) ||
      (contains(text, include) && await readOptional(file) === contents)
  }
  async function enable() {
    if (await enabled()) return
    await mkdir(join(home, '.ssh'), { recursive: true, mode: 0o700 })
    const fd = await open(config, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
    try {
      const text = await fd.readFile('utf8')
      const installed = contains(text, include)
      if (!installed) {
        if (/^\s*Host[\s=]+[^#\n]*\bduodian-vm\b/im.test(text)) throw Error(conflict)
        checkOptions(text)
      }
      if ((await readOptional(file)).startsWith(header)) await refresh()
      else await writeFile(file, contents, { mode: 0o600, flag: 'wx' })
      if (!installed) await fd.writeFile((text ? '\n' : '') + include)
    } finally { await fd.close() }
  }
  return { enable, enabled, refresh }
}
