import { createHash, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { readSync } from 'node:fs'
import { access, lstat, mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { configureAccount, readAccount } from './managed-network.mjs'
import { accountBrowser, browserHome } from './account-browser.mjs'
import { accountStore, baseFor, save, vmHomeFor } from './account-store.mjs'
import { ensureProject } from './live-share.mjs'
import { checkOverlap, directoryMapping, mappingTarget, mountDirectory } from './directory-mappings.mjs'
import { startCallbackForwards } from './callback-forwards.mjs'
import { resizeCpus, resizeMemory, resizeResources, withMemoryRestart } from './memory.mjs'
import { manageDisk } from './disk.mjs'
import { prepareImage, matchesDigest } from './image-cache.mjs'
import { imageUpdate } from './image-update.mjs'
import { codexQuota, usageBadge } from './agent-usage.mjs'
import { guestIdentity, loginName } from './identity.mjs'
import { availableSSHPort, defaultSSHPort, ipSSHConnection, pinExistingSSHPort, runningSSHPort, sshAlias } from './ssh-access.mjs'
import { vmSSHAgent } from './ssh-agent.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const instance = 'ubuntu'
const exists = async path => access(path).then(() => true, () => false)
const json = async path => JSON.parse(await readFile(path, 'utf8'))

// Only the status bar uses this short-lived SSH master. Keep the terminal,
// setup and network verification transports entirely separate.
export async function readStatus(vmHome, args, read) {
  if (args.length !== 2 || args[0] !== 'display' || !/^\d+$/.test(args[1])) return read()
  let socket, previous
  try {
    const dir = await lstat(vmHome)
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) || vmHome.includes('%')) return read()
    const guest = join(vmHome, instance)
    const pidFile = join(guest, 'ha.pid')
    const generation = createHash('sha256').update([process.ppid, args[1],
      (await stat(pidFile, { bigint: true })).mtimeNs].join(':'))
      .update(await readFile(pidFile))
      .update(await readFile(join(guest, 'ssh.config'))).digest('hex').slice(0, 16)
    socket = join(vmHome, 'status-' + generation)
    // Darwin also needs room for OpenSSH's temporary socket suffix.
    if (Buffer.byteLength(socket) > 86) return read()
    previous = await lstat(socket).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (previous && (!previous.isSocket() || previous.uid !== dir.uid)) return read()
  } catch { return read() }
  try {
    return await read(socket)
  } catch (error) {
    if (error.exitCode !== 255 && error.name !== 'AbortError') throw error
    // A stale master after sleep must not leave the display stuck. Never
    // unlink a replacement socket or terminate a user's terminal connection.
    if (previous && (await lstat(socket).catch(() => null))?.ino === previous.ino) {
      await rm(socket).catch(() => {})
    }
    return read()
  }
}

export function imageFor(manifest, arch) {
  const image = manifest[arch]
  if (!image || !/^https:\/\//.test(image.url) || !(image.checksumUrl === image.url + '.sha256' || /^[a-f0-9]{64}$/.test(image.sha256))) {
    throw new Error('此架构缺少有效的 Ubuntu 镜像地址或 SHA-256。')
  }
  return image
}

// Read the same expiring nftables set that admits guest traffic. A running
// proxy process or a previously successful probe alone cannot open this gate.
export function proxyStatus(snapshot) {
  const newline = snapshot.indexOf('\n')
  if (newline < 0) throw new Error('无法读取虚拟机代理状态。')
  const ip = snapshot.slice(0, newline).trim()
  const [table, error] = snapshot.slice(newline + 1).split('\x1e', 2)
  const { nftables } = JSON.parse(table)
  const gate = nftables.find(entry => entry.set?.family === 'inet' &&
    entry.set.table === 'duodian' && entry.set.name === 'online')?.set
  if (!gate || gate.type !== 'ifname' || (ip && !isIP(ip))) throw new Error('虚拟机代理状态无效。')
  const connected = Boolean(ip) && (gate.elem ?? []).some(entry => entry.elem?.val === 'duodian0' && entry.elem.expires > 0)
  return { connected, ip: ip || null, ...(!connected && error ? { error: error.trim() } : {}) }
}

// Called under vm.lock only when the guest needs a new login keyring or a
// previously managed one is locked. The credential survives image rebuilds.
export function desktopKey(profile, owner, create, invoke = spawnSync) {
  const id = createHash('sha256').update(JSON.stringify(['duodian-desktop-v1', profile, owner])).digest('hex')
  const helper = join(baseFor(profile), 'runtime/keychain')
  const call = (action, input) => invoke(helper, [action, id], { input, timeout: 8000, maxBuffer: 8192 })
  const read = call('get')
  if (read.status === 0 && read.stdout.length === 64 && /^[0-9a-f]+$/.test(read.stdout.toString())) return read.stdout
  if (read.status !== 3) throw Error('无法读取 Mac 钥匙串，请解锁后重试。')
  if (!create) throw Error('Mac 钥匙串中缺少此桌面的密钥，请恢复原钥匙串后重试。')
  const key = Buffer.from(randomBytes(32).toString('hex'))
  if (call('save', key).status !== 0) throw Error('无法将桌面密钥保存到 Mac 钥匙串。')
  return key
}

const cindyActions = ['install-cindy-global', 'install-cindy-cn', 'uninstall-cindy', 'update-cindy']

// The regular online check also reaches already-running VMs after a client
// upgrade. Only enqueue the guest job; apt must not block the status bar.
export async function maintainDesktop(snapshot, owner, state, enqueue) {
  const pending = snapshot.startsWith('desktop-auth\n')
  const status = proxyStatus(pending ? snapshot.slice('desktop-auth\n'.length) : snapshot)
  if (pending && status.connected && owner && state.ready && (state.profileId ?? state.guestUsername) === owner) {
    try { await enqueue() } catch { /* Retry on a later verified status poll. */ }
  }
  return status
}

function desktopJob(job, cindy = false) {
  if (!['installed', 'installing', 'missing', 'error'].includes(job?.status) &&
      !(cindy && job?.status === 'uninstalling')) throw Error('无法读取桌面环境状态。')
  const result = { status: job.status }
  if (typeof job.message === 'string') result.message = job.message.slice(0, 160)
  if (cindy && job.status === 'installed' && ['global', 'cn'].includes(job.edition)) result.edition = job.edition
  return result
}

export async function vmDesktop(operation, { owner, state, sshConfig, control, online, script, keyring }) {
  if (!owner || (state.profileId ?? state.guestUsername) !== owner || !state.ready) {
    throw Error('当前账号的虚拟环境尚未就绪。')
  }
  // A legacy viewer may still request "stop". Disconnecting is local only.
  if (operation === 'stop') return { status: 'done' }
  const modify = operation === 'install' || cindyActions.includes(operation)
  const startCindy = operation === 'start-cindy'
  if (!modify && !startCindy && !['status', 'open'].includes(operation)) throw Error('未知的桌面操作。')
  if (startCindy && !(await online())) throw Error('请先重连虚拟机代理，再启动 Cindy。')
  if (modify && operation !== 'uninstall-cindy' && !(await online())) throw Error('请先重连虚拟机代理，再' +
    (operation === 'install' ? '安装桌面环境。' : operation === 'update-cindy' ? '更新 Cindy。' : '安装 Cindy。'))
  const prefix = modify ? ['sudo', '-n'] : []
  const args = [...prefix, '/usr/bin/python3', '-I', '-c', script, operation]
  const signal = AbortSignal.timeout(operation === 'status' ? 12000 : 45000)
  let reply = await control(args, undefined, signal)
  if ((operation === 'open' || startCindy) && ['create-keyring', 'unlock-keyring'].includes(reply.trim())) {
    const key = keyring(reply.trim() === 'create-keyring')
    try { reply = await control(args, key, signal) }
    finally { key.fill(0) }
  }
  if (startCindy) {
    if (!['ready', 'skipped'].includes(reply.trim())) throw Error('未能启动 Cindy。')
    return { status: reply.trim() }
  }
  if (modify || operation === 'status') {
    const job = JSON.parse(reply)
    const result = desktopJob(job)
    if (job.cindy || cindyActions.includes(operation)) result.cindy = desktopJob(job.cindy, true)
    return result
  }
  if (reply.trim() !== 'ready') throw Error('未能打开虚拟机桌面。')
  return { status: 'ready', sshConfig }
}

export function projectMount(folder) {
  const key = createHash('sha256').update(folder).digest('hex').slice(0, 16)
  return { location: folder, mountPoint: '/workspace/' + key + '/' + basename(folder), writable: true }
}

// Lima rejects overlapping exports. A nested project can reuse its parent's share.
export function mountsFor(projects) {
  return projects.filter(folder => !projects.some(other => folder.startsWith(other + sep))).map(projectMount)
}

// Keep established guest paths even if a parent folder is added later.
export function projectFor(folder, roots) {
  const location = roots.filter(root => folder === root || folder.startsWith(root + sep))
    .sort((a, b) => b.length - a.length)[0] ?? folder
  const mount = projectMount(location)
  return { mount, cwd: join(mount.mountPoint, relative(location, folder)) }
}

// The guest and the Mac have different absolute paths. Match whole components
// and prefer the innermost share when both a project and its parent were added.
export function splitDirectory(roots, source, cwd, target, mappings = []) {
  const from = source === 'host' ? 'location' : 'mountPoint'
  const to = target === 'host' ? 'location' : 'mountPoint'
  const match = [...roots.map(projectMount), ...mappings].filter(m => cwd === m[from] || cwd.startsWith(m[from] + '/'))
    .sort((a, b) => b[from].length - a[from].length)[0]
  return { cwd: source === target ? cwd : match ? join(match[to], relative(match[from], cwd)) : '',
    mount: match }
}

// Read the cwd of this pane's foreground job (or its login shell). The boot-
// scoped receipt includes process start time so a reused PID cannot match.
const readShellDirectory = `import json, os, pathlib, re, sys
key = sys.argv[1]
def proc(pid):
    return pathlib.Path('/proc') / str(pid)
def fields(pid):
    return (proc(pid) / 'stat').read_text().rsplit(') ', 1)[1].split()
def current():
    if not re.fullmatch(r't[0-9][0-9a-z]*', key): return None
    receipt = pathlib.Path('/run/user') / str(os.getuid()) / 'duodian-terminals' / key
    try:
        pid, started = map(int, receipt.read_text().split())
        shell = fields(pid)
        if int(shell[19]) != started: return None
        foreground = int(shell[5])
        if foreground > 0:
            try:
                if fields(foreground)[3:5] == shell[3:5]:
                    return os.readlink(proc(foreground) / 'cwd')
            except OSError: pass
        return os.readlink(proc(pid) / 'cwd')
    except (OSError, ValueError, IndexError): return None
print(json.dumps(current()))`

const guestShell = `
. /etc/profile.d/duodian-network.sh || exit
if [ -r /etc/profile.d/duodian-claude.sh ]; then . /etc/profile.d/duodian-claude.sh || exit; fi
if [ -z "$1" ]; then cd "$HOME" || exit; fi
if [ -n "$2" ] && ! findmnt -T "$1" -t virtiofs,fuse.sshfs >/dev/null; then echo "项目挂载不可用" >&2; exit 1; fi
if [ -n "$3" ]; then
  receipts="/run/user/$(id -u)/duodian-terminals"
  (umask 077 && mkdir -p "$receipts" &&
    awk -v pid="$$" '{print pid, $22}' "/proc/$$/stat" > "$receipts/$3.tmp" &&
    mv -f "$receipts/$3.tmp" "$receipts/$3") || exit 1
fi
shift 3
if [ "$#" -eq 0 ] && [ -t 1 ] && [ -s /run/duodian-network-status ]; then cat /run/duodian-network-status >&2; echo >&2; fi
if [ "$#" -gt 0 ]; then exec "$@"; else exec "$SHELL" -l; fi`

// Cloud-init runs this before project setup on a new image. Keep Lima SSH and
// address configuration available until the persistent guest firewall is installed.
const bootstrapFirewall = `#!/bin/sh
set -eu
# These temporary kernel policies survive DHCP and networkd route changes.
# Remove them only after the nft rules have committed in boot_guard().
if /usr/local/lib/duodian-egress/nft list table inet duodian >/dev/null 2>&1; then exit 0; fi
policy() {
  family=$1; index=$2; priority=$3; action=$4; shift 4
  ip "$family" xfrm policy update dir out index "$index" priority "$priority" action "$action" "$@"
}
policy -4 0xda0001 100 allow src 127.0.0.0/8 dst 127.0.0.0/8
policy -4 0xda0009 100 allow proto tcp sport 22
policy -4 0xda0011 100 allow proto udp sport 68 dport 67
policy -6 0xda0019 100 allow src ::1/128 dst ::1/128
policy -6 0xda0021 100 allow src ::/0 dst ::/0 proto tcp sport 22
policy -6 0xda0029 100 allow src ::/0 dst ::/0 proto udp sport 546 dport 547
policy -6 0xda0031 100 allow src ::/0 dst ff02::/16 proto ipv6-icmp
policy -6 0xda0039 100 allow src ::/0 dst fe80::/10 proto ipv6-icmp
policy -4 0xda0041 200 block src 0.0.0.0/0 dst 0.0.0.0/0
policy -6 0xda0049 200 block src ::/0 dst ::/0
ip -4 xfrm policy update dir fwd index 0xda0052 priority 200 action block src 0.0.0.0/0 dst 0.0.0.0/0
ip -6 xfrm policy update dir fwd index 0xda005a priority 200 action block src ::/0 dst ::/0`

export function template(image, disk, mounts, username, localPort = defaultSSHPort) {
  const name = loginName(username)
  return {
    vmType: 'vz', mountType: 'virtiofs', mounts, images: [{ location: disk, digest: 'sha256:' + image.sha256 }],
    cpus: 2, memory: '2GiB', disk: '20GiB', containerd: { system: false, user: false },
    user: { name, home: '/home/' + name },
    // All boot and mount prerequisites ship in the Minimal image. In particular,
    // first boot must not wait on apt before the user has configured their proxy.
    provision: [{ mode: 'dependency', skipDefaultDependencyResolution: true, script: '#!/bin/sh\ntrue' },
      { mode: 'boot', script: bootstrapFirewall }],
    ssh: { localPort, loadDotSSHPubKeys: false, forwardAgent: false }, propagateProxyEnv: false,
  }
}

function command(program, args, env, input, signal, stdinFd, stdoutFd) {
  return new Promise((ok, fail) => {
    const p = spawn(program, args, { env, signal, stdio: [stdinFd ?? 'pipe', stdoutFd ?? 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout?.on('data', data => { out = (out + data).slice(-65536) })
    p.stderr.on('data', data => { err = (err + data).slice(-65536) })
    p.once('error', fail)
    p.on('close', code => code === 0 ? ok(out) : fail(Object.assign(new Error(err.trim().slice(-1400) || '命令未完成。'), { exitCode: code })))
    p.stdin?.on('error', () => {})
    p.stdin?.end(input)
  })
}

// Installing the firewall changes routing while the installing SSH connection
// is still open. The guest writes the revision only after the rules commit.
export async function waitForFirewallInstall(install, readRevision, revision,
  { timeoutMs = 95_000, intervalMs = 750, reconnectMs = 5_000 } = {}) {
  const transport = new AbortController()
  const deadline = AbortSignal.timeout(timeoutMs)
  let endedAt, failure
  const installing = install(transport.signal).catch(error => { failure = error })
    .finally(() => { endedAt = Date.now() })
  try {
    while (!deadline.aborted) {
      const current = await readRevision(deadline).catch(() => '')
      if (current.trim() === revision) return
      // An SSH disconnect (255) can race the final write. Other installer
      // failures, such as unpacking the bundle, belong to the guest itself.
      if (failure && failure.exitCode !== 255) throw failure
      if (endedAt !== undefined && Date.now() - endedAt >= reconnectMs) {
        throw failure ?? new Error('虚拟机尚未确认网络保护组件安装完成。')
      }
      await delay(intervalMs, undefined, { signal: deadline })
    }
  } catch (error) {
    if (!deadline.aborted) throw error
  } finally {
    transport.abort()
    await installing
  }
  throw Object.assign(new Error('等待虚拟机确认网络保护组件安装超时，请重试。'), { exitCode: 124 })
}

// Bound the entire setup, including Lima's SSH child and time spent waiting for
// the lock. Only this invocation gets a new process group, never the running VM.
export function boundedSetup(program, args, env, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, detached: true, stdio: 'inherit' })
    let expired = false
    const stop = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') }
        catch (error) { if (error.code !== 'ESRCH') throw error }
      }
    }
    const timer = setTimeout(() => { expired = true; stop() }, timeoutMs)
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    child.once('error', reject)
    child.once('close', code => {
      clearTimeout(timer)
      process.off('SIGTERM', stop)
      process.off('SIGINT', stop)
      resolve(expired ? 124 : code ?? 1)
    })
  })
}

async function main() {
  const [profileArg, action, ...args] = process.argv.slice(2)
  if (!profileArg || !isAbsolute(profileArg)) throw new Error('缺少工作台配置目录。')
  const profile = await realpath(profileArg)
  const data = join(profile, 'ubuntu')
  await mkdir(data, { recursive: true, mode: 0o700 })
  const base = baseFor(profile)
  const receiving = action === 'account-browser' && ['receive', 'delete-received'].includes(args[0])
  if (receiving && !/^received-[a-f0-9]{64}$/.test(basename(base))) throw Error('接收目录不正确。')
  const cache = join(receiving ? dirname(base) : base, 'ubuntu')
  await mkdir(cache, { recursive: true, mode: 0o700 })
  const browser = action === 'account-browser'
  if (browser && (base !== profile || profile !== profileArg)) throw Error('开户配置目录不正确。')
  const vmHome = browser ? browserHome(base) : vmHomeFor(profile)
  const sshConfig = join(vmHome, instance, 'ssh.config')
  const sshHost = 'lima-' + instance
  const lima = join(here, 'lima/bin/limactl')
  const env = { ...process.env, LIMA_HOME: vmHome }
  // Use independent management connections so a transport stranded by a rule
  // change cannot block verification or disrupt the user's terminal sessions.
  const guestControl = (args, input, signal, stdinFd, statusSocket, stdoutFd) => {
    const remote = args.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')
    const transport = statusSocket
      ? ['-S', statusSocket, '-o', 'ControlMaster=auto', '-o', 'ControlPersist=15s', '-o', 'ClearAllForwardings=yes']
      : ['-o', 'ControlPath=none', '-o', 'ControlMaster=no']
    return command('/usr/bin/ssh', ['-T', '-F', sshConfig,
      ...transport, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
      '-o', 'ServerAliveInterval=3', '-o', 'ServerAliveCountMax=3', sshHost, remote], env, input, signal, stdinFd, stdoutFd)
  }
  const guestNetwork = async (operation, args = [], input, signal) => {
    const script = await readFile(join(here, 'mihomo-guest.py'), 'utf8')
    return guestControl(['sudo', '-n', 'timeout', '-k', '5s', '90s',
      'python3', '-c', script, operation, ...args], input, signal)
  }
  const report = step => { if (action === 'locked-account-proxy') console.log(step) }
  const ctl = (...args) => command(lima, args, env)
  const kernel = imageFor(await json(join(here, 'kernels.json')), process.arch)
  async function verifiedKernel(download) {
    const bundled = join(here, 'mihomo-linux.gz')
    const cached = join(cache, kernel.sha256 + '.gz')
    for (const path of [bundled, cached]) {
      const bytes = await readFile(path).catch(e => { if (e.code !== 'ENOENT') throw e })
      if (bytes && createHash('sha256').update(bytes).digest('hex') === kernel.sha256) return bytes
    }
    if (!download) throw new Error('代理内核需要重新下载。')
    const part = cached + '.part'
    await phase('正在下载代理内核…')
    try {
      await command('/usr/bin/curl', ['--fail', '--silent', '--show-error', '--location', '--proto', '=https',
        '--proto-redir', '=https', '--connect-timeout', '20', '--max-time', '600', '--output', part, kernel.url], env)
      const bytes = await readFile(part)
      if (createHash('sha256').update(bytes).digest('hex') !== kernel.sha256) throw new Error('代理内核校验失败。')
      await rename(part, cached)
      return bytes
    } finally { await rm(part, { force: true }) }
  }
  async function ensureFirewall() {
    report('firewall-check')
    const script = await readFile(join(here, 'mihomo-guest.py'))
    const revision = createHash('sha256').update(script).digest('hex')
    const readRevision = signal => guestControl(['sudo', '-n', 'cat', '/usr/local/lib/duodian-egress/revision'], undefined, signal)
    const current = await readRevision().catch(() => '')
    if (current.trim() !== revision) {
      report('firewall-install')
      await guestControl(['sudo', '-n', 'sh', '-c', bootstrapFirewall])
      const archive = await readFile(join(here, 'firewall.tar.gz'))
      await waitForFirewallInstall(signal => guestNetwork('initialize', [], archive, signal), readRevision, revision)
    }
    report('firewall-verify')
    await guestNetwork('ensure')
  }
  async function applyProxy(raw, fingerprint, addresses, expectedIp) {
    report('proxy-prepare')
    await guestNetwork('quiesce')
    const archive = await verifiedKernel(false)
    const installed = await ctl('shell', '--workdir=/', instance, 'test', '-x', '/usr/local/lib/duodian-mihomo/' + kernel.sha256)
      .then(() => true, () => false)
    if (!installed) {
      report('kernel-install')
      await guestNetwork('install', [kernel.sha256], archive)
    }
    report('proxy-apply')
    await guestNetwork('apply', [kernel.sha256, fingerprint], JSON.stringify({ yaml: raw.toString(), addresses, expectedIp }))
  }
  async function resolveNodes(raw) {
    // Resolve bootstrap addresses on the Mac while guest DNS is still locked.
    const hosts = JSON.parse(await guestNetwork('hosts', [], raw))
    const addresses = Object.fromEntries(await Promise.all(hosts.map(async host => {
      if (isIP(host)) return [host, [host]]
      try { return [host, (await lookup(host, { all: true })).map(r => r.address)] }
      catch { return [host, []] }
    })))
    return addresses
  }
  const stateFile = join(data, 'state.json')
  const state = await exists(stateFile) ? await json(stateFile) : { ready: false, projects: [] }
  state.projects ??= []
  const config = join(vmHome, instance, 'lima.yaml')
  const phase = (text, fraction, downloading = false) => save(join(data, 'progress.json'), { text, fraction, downloading })
  async function start() {
    if (!await exists(config)) throw new Error('请先完成 Ubuntu 初始化。')
    await ctl('start', '--tty=false', '--timeout=5m', instance)
    startCallbackForwards(dirname(config))
  }
  const lockTimeout = { desktop: '5', 'ssh-agent': '2', 'enable-ssh-alias': '2', 'begin-image': '2', 'add-mapping': '20', 'remove-mapping': '20', 'disconnect-proxy': '20', 'account-proxy': '20', 'claude-token': '20', 'resize-disk': '20', 'resize-memory': '20', 'resize-cpus': '20', 'resize-resources': '20' }
  const lockArgs = (operation, ...params) => [
    '-k', '-t', lockTimeout[operation] ?? '540', join(cache, 'vm.lock'), process.execPath, fileURLToPath(import.meta.url),
    profile, 'locked-' + operation, ...params,
  ]
  const locked = (operation, ...params) => spawnSync('/usr/bin/lockf', lockArgs(operation, ...params), { env, stdio: 'inherit' })

  if (['account-proxy', 'claude-token', 'disconnect-proxy'].includes(action)) {
    process.exitCode = await boundedSetup('/usr/bin/lockf', lockArgs(action), env)
    return
  }
  if ((action === 'desktop' && (['open', 'start-cindy'].includes(args[0]) || cindyActions.includes(args[0]))) ||
      ['download', 'select-account', 'logout', 'boot', 'mount', 'ensure', 'resize-disk', 'resize-memory', 'resize-cpus', 'resize-resources', 'begin-image', 'add-mapping', 'remove-mapping', 'enable-ssh-alias', 'ssh-agent'].includes(action)) {
    const p = locked(action, ...args)
    if (p.error) throw p.error
    process.exitCode = p.status ?? 1
    return
  }
  let owner
  if (browser) {
    const script = await readFile(join(here, 'desktop-guest.py'), 'utf8')
    const source = imageFor(await json(join(here, 'images.json')), process.arch)
    const result = await accountBrowser(args[0], {
      base, ctl, template, sshConfig, source, online: currentProxy,
      image: async () => {
        const image = await prepareImage({ source, cache, download: false })
        if (!await matchesDigest(image.disk, image.sha256)) throw Error('invalid image')
        return image
      },
      protect: async user => {
        // The delivered disk carries the recipient's own account name, so check
        // against the guest this instance was created with rather than a fixed one.
        if ((await guestControl(['id', '-un'])).trim() !== loginName(user)) throw Error('invalid guest')
        await ensureFirewall()
      },
      quiesce: () => guestNetwork('quiesce', [], undefined, AbortSignal.timeout(12000)),
      proxy: async ({ proxyYaml, expectedIp }) => {
        await guestNetwork('quiesce')
        const addresses = await resolveNodes(proxyYaml)
        await applyProxy(Buffer.from(proxyYaml), randomBytes(32).toString('hex'), addresses, expectedIp)
      },
      desktop: async (op, layer) => {
        const command = ['/usr/bin/python3', '-I', '-c', script, op]
        if (['install', 'capture', 'export-layer', 'restore'].includes(op)) command.unshift('sudo', '-n')
        if (op === 'export-layer') {
          const temp = layer + '.' + randomBytes(12).toString('hex')
          const out = await open(temp, 'wx', 0o600)
          try {
            await guestControl(command, undefined, AbortSignal.timeout(300000), undefined, undefined, out.fd)
            if (!(await out.stat()).size) throw Error('empty layer')
            await rename(temp, layer)
          } finally { await out.close(); await rm(temp, { force: true }) }
          return
        }
        if (op === 'restore') {
          const status = JSON.parse(await guestControl(['/usr/bin/python3', '-I', '-c', script, 'status'],
            undefined, AbortSignal.timeout(45000)))
          if (status.status === 'installed' || status.status === 'installing') return status
          if (!(await lstat(layer)).isFile()) throw Error('invalid desktop layer')
          const file = await open(layer, 'r')
          try { return JSON.parse(await guestControl(command, undefined, AbortSignal.timeout(300000), file.fd)) }
          finally { await file.close() }
        }
        const result = await guestControl(command, undefined, AbortSignal.timeout(45000))
        if (!['browser', 'received'].includes(op)) return JSON.parse(result)
        if (result.trim() !== 'ready') throw Error('browser failed')
      },
    })
    if (result === false) process.exitCode = 1
    return
  }
  const store = await accountStore(base, target => (...params) =>
    command(lima, params, { ...env, LIMA_HOME: vmHomeFor(target) }))
  if (action === 'locked-select-account') {
    console.log(JSON.stringify(await store.select(await readAccount(process.stdin))))
    return
  }
  if (action === 'locked-logout') { await store.logout(profile); return }
  owner = store.active(profile)
  if (action !== 'locked-download' && !owner) throw new Error('此虚拟环境未登录。')
  if (action === 'mobile-access') {
    if (args.length !== 1 || !['enable', 'disable'].includes(args[0]) || (state.profileId ?? state.guestUsername) !== owner) throw Error('虚拟环境账号已改变。')
    const preference = join(data, 'mobile-access')
    if (args[0] === 'enable') await save(preference, owner)
    else await rm(preference, { force: true })
    console.log(JSON.stringify(args[0] === 'enable'))
    return
  }
  if (action === 'locked-disconnect-proxy') {
    if ((state.profileId ?? state.guestUsername) !== owner) throw new Error('虚拟环境账号已改变。')
    await guestNetwork('quiesce')
    return
  }
  if (action === 'agent-usage') {
    // Keep the collector in the managed guest, including any credential used
    // to scope its receipt. SSH returns only the two numeric usage windows.
    const readClaude = async () => {
      if (!state.ready) return null
      const collector = await readFile(join(here, 'claude-usage.py'), 'utf8')
      const hash = createHash('sha256').update(collector).digest('hex')
      const script = `
set -eu
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
command -v claude >/dev/null || exit 1
umask 077
dir="$HOME/.local/share/duodian-terminal"
mkdir -p "$dir"
file="$dir/claude-usage.py"
exec 9>"$dir/usage-install.lock"
flock 9
if [ ! -f "$file" ] || [ "$(cat "$dir/usage-installed" 2>/dev/null)" != "$1" ]; then
  tmp=$(mktemp "$dir/.usage.XXXXXXXX")
  trap 'rm -f "$tmp"' EXIT
  cat > "$tmp"
  echo "$1  $tmp" | sha256sum -c --status
  mv -f "$tmp" "$file"
  /usr/bin/python3 "$file" install
  echo "$1" > "$dir/usage-installed"
fi
exec 9>&-
[ -r /etc/profile.d/duodian-claude.sh ] && . /etc/profile.d/duodian-claude.sh
[ -n "\${CLAUDE_CODE_OAUTH_TOKEN:-}" ] || exit 1
exec /usr/bin/python3 "$file" read`
      const raw = await guestControl(['sh', '-c', script, 'usage', hash], collector, AbortSignal.timeout(7000))
      return usageBadge('Claude', '虚拟环境', JSON.parse(raw))
    }
    const [claude, codex] = await Promise.all([
      readClaude().catch(() => null),
      codexQuota().then(value => usageBadge('Codex', '本机', value)),
    ])
    console.log(JSON.stringify([claude, codex].filter(Boolean)))
    return
  }
  async function currentProxy() {
    const check = action === 'proxy-status' ? `
      if test -x /usr/bin/xfce4-session && ! test -f /run/duodian-desktop-auth.ready &&
         test -z "$(find /run/duodian-desktop-auth.retry -mmin -5 -print 2>/dev/null)"; then
        echo desktop-auth
      fi
    ` : ''
    const snapshot = await readStatus(vmHome, action === 'proxy-status' ? args : [], socket => guestControl(['sudo', '-n', 'sh', '-ec',
      check + 'cat /etc/duodian-mihomo/expected-ip; echo; /usr/local/lib/duodian-egress/nft -j list set inet duodian online; printf "\\036"; if test -f /etc/duodian-mihomo/config-error; then cat /etc/duodian-mihomo/config-error; fi'],
      undefined, AbortSignal.timeout(4500), undefined, socket))
    return maintainDesktop(snapshot, owner, state, async () => {
      const script = await readFile(join(here, 'desktop-guest.py'), 'utf8')
      await guestControl(['sudo', '-n', '/usr/bin/python3', '-I', '-c', script, 'repair-auth'],
        undefined, AbortSignal.timeout(3500))
    })
  }
  if (action === 'desktop' || action === 'locked-desktop') {
    if (args.length !== 1) throw Error('缺少桌面操作。')
    const reply = await vmDesktop(args[0], { owner, state, sshConfig, control: guestControl,
      keyring: create => desktopKey(profile, owner, create),
      online: async () => (await currentProxy()).connected,
      script: await readFile(join(here, 'desktop-guest.py'), 'utf8') })
    console.log(JSON.stringify(reply))
    return
  }
  if (action === 'proxy-status') {
    console.log(JSON.stringify(await currentProxy()))
    return
  }
  const bootName = action === 'locked-boot' ? loginName(args[1] ?? state.pendingGuestUsername ?? state.guestUsername ?? args[0]) : null
  if (bootName && args[0] !== owner) throw new Error('当前账号与虚拟环境不匹配。')
  const identity = guestIdentity({ ctl, instance, config, state, saveState: value => save(stateFile, value) })
  const aliasFor = port => sshAlias({ vmHome, baseHome: vmHomeFor(base), username: state.guestUsername, port })
  async function liveAlias() {
    const info = JSON.parse(await ctl('list', '--json', instance))
    const port = runningSSHPort(info)
    if (!port || info.config.user.name !== state.guestUsername) throw Error('请先启动当前账号的虚拟机。')
    return aliasFor(port)
  }
  const roots = state.mountRoots ?? mountsFor(state.projects).map(mount => mount.location)
  const guest = (params, input) => command(lima, ['shell', '--workdir=/', instance, ...params], env, input)
  const mappings = () => (state.directoryMappings ?? []).map(folder => directoryMapping(folder, state.guestUsername))
  async function restoreMappings() {
    // An unplugged Mac volume must not block other shares or the login screen.
    for (const mount of mappings()) {
      try { await mountDirectory(mount, guest, env) }
      catch (e) { console.error(mount.guestPath + '：' + e.message) }
    }
  }
  async function listMappings() {
    return Promise.all(mappings().map(async mount => {
      const { location, guestPath } = mount
      const mounted = await mappingTarget(mount, guest, 'status').then(s => s === 'mounted', () => false)
      return { location, guestPath, mounted }
    }))
  }
  async function restoreProjects() {
    for (const folder of state.projects) {
      const { mount, cwd } = projectFor(folder, roots)
      await ensureProject(mount, cwd, guest, env)
    }
    await restoreMappings()
  }
  const update = imageUpdate({ vmHome, instance, state, stateFile, owner, ctl, start, template, identity, ensureFirewall, phase, restoreProjects })
  const imageCache = async opts => prepareImage({
    source: imageFor(await json(join(here, 'images.json')), process.arch),
    cache, phase, command: (program, args) => command(program, args, env), ...opts,
  })
  const jobFile = join(data, 'image-job.json')
  async function imageJob() {
    const job = await exists(jobFile) ? await json(jobFile) : { status: 'idle' }
    if (state.imageConfigPending) return { status: 'configuring', timestamp: job.timestamp ?? 0 }
    if (job.status === 'running') {
      try { process.kill(job.pid, 0) }
      catch (e) {
        if (e.code !== 'ESRCH') throw e
        return { status: 'error', message: '镜像更新已中断，请重试。' }
      }
      job.message = (await json(join(data, 'progress.json')).catch(() => ({}))).text
    }
    return job
  }
  if (action === 'image-status') {
    console.log(JSON.stringify(await imageJob()))
    return
  }
  if (action === 'locked-begin-image') {
    const [operation, digest] = args
    const previous = await imageJob()
    if (previous.status === 'running' || previous.status === 'configuring') { console.log(JSON.stringify(previous)); return }
    if (operation !== 'download' && !(operation === 'apply' && previous.status === 'available' && previous.digest === digest)) {
      throw Error('请先重新下载并校验镜像。')
    }
    await phase(operation === 'download' ? '正在获取镜像版本…' : '正在检查虚拟机…')
    const child = spawn('/usr/bin/lockf', lockArgs('image-job', operation, digest ?? ''), { env, detached: true, stdio: 'ignore' })
    await new Promise((ok, fail) => { child.once('spawn', ok); child.once('error', fail) })
    child.unref()
    const job = { status: 'running', pid: child.pid, operation }
    await save(jobFile, job)
    console.log(JSON.stringify(job))
    return
  }
  if (action === 'locked-image-job') {
    try {
      await update.recover()
      const applying = args[0] === 'apply'
      const image = await imageCache({ refresh: !applying, download: !applying })
      if (applying && (image.sha256 !== args[1] || !await matchesDigest(image.disk, image.sha256))) {
        throw Error('镜像缓存已改变，请重新下载并确认更新。')
      }
      const info = JSON.parse(await ctl('list', '--json', instance))
      const same = state.imageSha256 === image.sha256 || info.config.images?.[0]?.digest === 'sha256:' + image.sha256
      let status = same ? 'current' : 'available'
      if (applying && !same) {
        await update.apply(image)
        status = 'configuring'
      }
      await save(jobFile, { status, digest: image.sha256, timestamp: Date.now() })
    } catch (e) { await save(jobFile, { status: 'error', message: e.message }) }
    return
  }
  const resize = new Map([
    ['locked-resize-resources', resizeResources],
    ['locked-resize-memory', resizeMemory],
    ['locked-resize-cpus', resizeCpus],
  ]).get(action)
  if (resize || ['locked-boot', 'locked-account-proxy', 'locked-claude-token', 'locked-mount', 'locked-ensure', 'locked-resize-disk', 'locked-add-mapping', 'locked-remove-mapping'].includes(action)) await update.recover()
  if (action === 'locked-download' || action === 'locked-boot') {
    if (action === 'locked-download') {
      await access(lima, 1)
      await phase('正在检查代理内核…')
      await verifiedKernel(true)
    }
    if (bootName && await exists(config)) {
      if (!await exists(join(dirname(config), 'disk'))) throw new Error('找不到已有 Ubuntu 的磁盘，请恢复虚拟机文件后重试。')
      await pinExistingSSHPort({ ctl, instance, vmHome })
      await identity.verify(owner, bootName)
      await restoreMappings()
      return
    }
    await phase('正在校验 Ubuntu 镜像…')
    const image = await imageCache({ download: action === 'locked-download' })
    const disk = image.disk
    if (action === 'locked-boot') {
      const source = join(data, 'template.yaml')
      await save(source, template(image, disk, [], bootName, await availableSSHPort()))
      await ctl('create', '--tty=false', '--name=' + instance, source)
      state.imageSha256 = image.sha256
      await identity.verify(owner, bootName)
    }
    return
  }
  if (action === 'locked-account-proxy' || action === 'locked-claude-token') {
    report('guest-connect')
    const account = await readAccount(process.stdin)
    const expected = account.guestUsername ?? account.username
    const pending = state.guestUsername === owner && state.pendingGuestUsername === expected
    if (owner !== account.username || (state.profileId ?? state.guestUsername) !== owner ||
        (state.guestUsername !== expected && !pending) || (await ctl('shell', '--workdir=/', instance, 'id', '-un')).trim() !== state.guestUsername) {
      throw new Error('虚拟机用户与当前登录账号不一致，请重试。')
    }
    if (Object.hasOwn(account, 'claudeOauthToken')) {
      report('claude-token')
      const token = account.claudeOauthToken
      if (token !== null && typeof token !== 'string') throw new Error('Claude 凭据格式无效。')
      const script = await readFile(join(here, 'claude-environment.py'), 'utf8')
      await guestControl(['sudo', '-n', 'python3', '-c', script, state.guestUsername], token ?? '', AbortSignal.timeout(20_000))
    } else if (action === 'locked-claude-token') throw new Error('缺少 Claude 凭据配置。')
    if (action === 'locked-claude-token') return
    await ensureFirewall()
    // Revoke an old assignment before resolving the newly issued nodes.
    report('assignment-check')
    await guestNetwork('align', [], JSON.stringify(account.expectedIp ?? null))
    if (account.expectedIp) report('node-resolve')
    const addresses = account.expectedIp ? await resolveNodes(account.proxyYaml) : {}
    report('config-check')
    await configureAccount(account, {
      receipt: async () => (await guestNetwork('receipt')).trim(),
      ensure: async () => {
        report('firewall-verify')
        await guestNetwork('ensure')
        if (account.expectedIp && account.proxyYaml.trim()) {
          // systemctl start leaves active units and their connections intact.
          await guestControl(['sudo', '-n', 'sh', '-ec', `
            grep -Fq "ExecStart=/usr/local/lib/duodian-mihomo/$1 " /etc/systemd/system/duodian-mihomo.service
            exec systemctl start duodian-mihomo.service duodian-proxy-watch.service`, 'ensure', kernel.sha256])
        }
      },
      migrateReceipt: (previous, current) => guestControl(['sudo', '-n', 'sh', '-ec', `
        file=/var/lib/duodian-account/network.sha256
        test "$(cat "$file")" = "$1"
        umask 077
        printf %s "$2" > "$file.next"
        mv -f "$file.next" "$file"`, 'migrate', previous, current]),
      apply: (fingerprint, raw) => applyProxy(raw, fingerprint, addresses, account.expectedIp),
    }, addresses)
    startCallbackForwards(dirname(config))
    delete state.imageConfigPending
    await vmSSHAgent(vmHome, state, 'restore').catch(() => {})
    await save(stateFile, { ...state, ready: true, network: 'protected' })
    // Optional Mac SSH shortcuts must never block account setup.
    await liveAlias().then(alias => alias.refresh()).catch(() => {})
    if (await exists(join(vmHome, '_image-update', 'journal.json'))) {
      await save(jobFile, { status: 'updated', digest: state.imageSha256 })
      await update.recover({ proxyReady: true })
    }
    return
  }
  if (!state.ready) throw new Error('请先完成 Ubuntu 代理设置。')
  if (action === 'locked-ssh-agent') {
    if ((state.profileId ?? state.guestUsername) !== owner) throw Error('虚拟环境用户不匹配。')
    if (args.length !== 1 || !['enable', 'disable'].includes(args[0])) throw Error('无效的 SSH Agent 操作。')
    const agent = await vmSSHAgent(vmHome, state, args[0])
    await save(stateFile, state)
    console.log(JSON.stringify(agent))
    return
  }
  if (action === 'locked-enable-ssh-alias') {
    if ((state.profileId ?? state.guestUsername) !== owner) throw Error('虚拟环境用户不匹配。')
    await (await liveAlias()).enable()
    console.log(JSON.stringify(true))
    return
  }
  if (['list-mappings', 'locked-add-mapping', 'locked-remove-mapping'].includes(action)) {
    if ((state.profileId ?? state.guestUsername) !== owner) throw Error('虚拟环境用户不匹配。')
    if (action !== 'list-mappings') {
      const [source] = args
      if (!source || !isAbsolute(source)) throw Error('请选择一个 Mac 文件夹。')
      const adding = action === 'locked-add-mapping'
      const known = state.directoryMappings ?? []
      const folder = adding && !known.includes(source)
        ? await realpath(source).catch(() => { throw Error('Mac 文件夹不可用：' + source) })
        : source
      const mount = directoryMapping(folder, state.guestUsername)
      if (adding) {
        checkOverlap(mappings(), mount)
        await mountDirectory(mount, guest, env)
        if (!known.includes(folder)) {
          try { await save(stateFile, { ...state, directoryMappings: [...known, folder] }) }
          catch (e) { await mappingTarget(mount, guest, 'remove'); throw e }
          state.directoryMappings = [...known, folder]
        }
      } else if (known.includes(folder)) {
        const info = JSON.parse(await ctl('list', '--json', instance))
        if (info.status !== 'Stopped') await mappingTarget(mount, guest, 'remove')
        const remaining = known.filter(f => f !== folder)
        await save(stateFile, { ...state, directoryMappings: remaining })
        state.directoryMappings = remaining
      }
    }
    console.log(JSON.stringify(await listMappings()))
    return
  }
  if (action === 'paste-image') {
    if ((state.profileId ?? state.guestUsername) !== owner) throw new Error('虚拟环境用户不匹配。')
    const [path] = args
    const suffix = extname(path ?? '').toLowerCase()
    if (!isAbsolute(path ?? '') || !/^\.[a-z0-9]{1,8}$/.test(suffix)) throw new Error('无效的图片路径。')
    const image = await open(path, 'r')
    try {
      const info = await image.stat()
      if (!info.isFile() || !info.size) throw new Error('图片为空或无法读取。')
      const receive = `umask 077
file=$(mktemp --suffix="$1" /tmp/duodian-paste-XXXXXXXXXX)
trap 'rm -f -- "$file"' EXIT
cat > "$file"
test "$(wc -c < "$file")" -eq "$2"
printf '%s' "$file"
trap - EXIT`
      const dest = await guestControl(['sh', '-ec', receive, 'paste-image', suffix, String(info.size)],
        undefined, AbortSignal.timeout(60_000), image.fd)
      console.log(JSON.stringify(dest))
    } finally {
      await image.close()
    }
    return
  }
  if (resize) {
    if ((state.profileId ?? state.guestUsername) !== owner) throw new Error('虚拟环境用户不匹配。')
    if (args.length < 2 || args.length > 3) throw new Error('请指定目标值并确认虚拟机状态。')
    if (state.imageConfigPending || await exists(join(data, 'disk-resize.json'))) throw new Error('请先完成镜像更新或磁盘扩容。')
    const targets = action === 'locked-resize-resources' ? JSON.parse(args[0]) : args[0]
    const panes = JSON.parse(args[2] ?? '{}')
    // The window uses the same recovery journal for any resource change.
    const resizeCtl = (command, ...params) => command === 'stop'
      ? withMemoryRestart(join(data, 'memory-panes.json'), panes, () => ctl(command, ...params))
      : ctl(command, ...params)
    const info = await resize({ ctl: resizeCtl, instance, start, restoreGuest: async () => {
      await ensureFirewall()
      await restoreProjects()
    } }, targets, args[1])
    console.log(JSON.stringify(info))
    return
  }
  if (action === 'disk-info' || action === 'locked-resize-disk') {
    if ((state.profileId ?? state.guestUsername) !== owner) throw new Error('虚拟环境用户不匹配。')
    if (action === 'locked-resize-disk' && args.length !== 1) throw new Error('请指定目标磁盘容量。')
    const disk = await manageDisk({ ctl, instance, data, start, ensureFirewall, guestControl },
      action === 'locked-resize-disk' ? args[0] : undefined)
    if (action === 'locked-resize-disk') await restoreMappings()
    if (action === 'disk-info') disk.sshAgent = await vmSSHAgent(vmHome, state, 'status')
    if (action === 'disk-info' && disk.sshPort && await exists(join(vmHome, '_config/user')) &&
        await exists(join(vmHome, instance, 'ssh.known_hosts'))) {
      disk.sshAlias = await aliasFor(disk.sshPort).enabled().catch(() => false)
      Object.assign(disk, ipSSHConnection({ vmHome, username: state.guestUsername, port: disk.sshPort }))
    }
    disk.mobileAccess = await exists(join(data, 'mobile-access')) && await json(join(data, 'mobile-access')) === owner
    console.log(JSON.stringify(disk))
    return
  }
  if (action === 'locked-ensure' || action === 'locked-mount') {
    if ((state.profileId ?? state.guestUsername) !== owner) throw new Error('虚拟环境用户不匹配。')
    const stopped = mappings().length && JSON.parse(await ctl('list', '--json', instance)).status === 'Stopped'
    if (state.pendingGuestUsername) await identity.verify(owner, state.pendingGuestUsername)
    else await start()
    await ensureFirewall()
    if (stopped) await restoreMappings()
    if (state.sshAgent?.enabled) {
      const previous = state.sshAgent.managed
      await vmSSHAgent(vmHome, state, 'restore').catch(() => {})
      if (previous !== state.sshAgent.managed) await save(stateFile, state)
    }
    if (action === 'locked-ensure' && !args[0]) return
    if (action === 'locked-ensure' && args[1] === 'mapping') {
      const mount = mappings().find(m => m.location === args[0])
      if (!mount) throw Error('此目录映射已移除。')
      await mountDirectory(mount, guest, env)
      return
    }
    if (!args[0] || !isAbsolute(args[0])) throw new Error('请选择一个项目文件夹。')
    const folder = await realpath(args[0])
    if (folder === '/' || !(await stat(folder)).isDirectory()) throw new Error('请选择一个项目文件夹。')
    if (action === 'locked-ensure' && !state.projects.includes(folder)) throw new Error('此项目尚未挂载。')
    const { mount, cwd } = projectFor(folder, roots)
    await ensureProject(mount, cwd, guest, env)
    if (action === 'locked-mount') {
      const projects = [...new Set([...state.projects, folder])]
      const mountRoots = [...new Set([...roots, mount.location])]
      await save(stateFile, { ...state, projects, mountRoots })
      console.log(JSON.stringify({ folder }))
    }
    return
  }
  if (action === 'shell' || action === 'split-shell' || action === 'reopen-shell') {
    const [folder, ...params] = args
    if (folder && !state.projects.includes(folder)) throw new Error('此项目尚未挂载。')
    let cwd = folder ? projectFor(folder, roots).cwd : ''
    let ensureFolder = folder || ''
    let mapped = false
    let argv = params
    if (action === 'split-shell') {
      const [source, origin, target, ...commandArgs] = params
      if (!['host', 'guest'].includes(source) || !['host', 'guest'].includes(target)) throw new Error('无效的分屏位置。')
      argv = commandArgs
      if (source === 'host') {
        cwd = await realpath(origin)
      } else if (origin) {
        const live = JSON.parse(await guestControl(['python3', '-c', readShellDirectory, origin], undefined, AbortSignal.timeout(5000)))
        if (live) cwd = live
        else console.error('未取得原终端的当前目录，按工作区起始位置打开。')
      }
      const dest = splitDirectory(roots, source, cwd, target, mappings())
      mapped = Boolean(dest.mount?.tag)
      cwd = dest.cwd
      ensureFolder = dest.mount?.location ?? ''
      if (target === 'host') {
        const path = cwd ? await realpath(cwd) : homedir()
        if (dest.mount && path !== dest.mount.location && !path.startsWith(dest.mount.location + '/')) {
          throw new Error('目标目录位于共享目录之外。')
        }
        process.chdir(path)
        const shell = process.env.SHELL || '/bin/zsh'
        process.execve('/usr/bin/env', ['env', '--', ...(argv.length ? argv : [shell, '-l'])], { ...process.env, PWD: path })
        return
      }
    }
    while (locked('ensure', ensureFolder, mapped ? 'mapping' : 'project').status !== 0) {
      if (action !== 'reopen-shell' || !process.stdin.isTTY) throw new Error('Ubuntu 启动失败。')
      console.error('虚拟环境尚未就绪。按回车重试，按 Ctrl+D 关闭此分屏。')
      const line = Buffer.alloc(256)
      if (!readSync(0, line, 0, line.length, null)) return
    }
    if (action === 'reopen-shell') console.error('虚拟机已重启，已在工作区目录重新打开终端。')
    const terminal = process.env.HC_TERMINAL_ID || ''
    const cmd = ['shell', '--workdir=' + (cwd || '/'), instance, 'sh', '-c', guestShell,
      'sh', cwd, ensureFolder, /^t[0-9][0-9a-z]*$/.test(terminal) ? terminal : '', ...argv]
    const session = spawnSync(lima, cmd, { env, stdio: 'inherit' })
    if (session.error) throw session.error
    process.exitCode = session.status ?? 1
    return
  }
  throw new Error('未知的 Ubuntu 操作。')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = error.exitCode === 124 ? 124 : 1 })
}
