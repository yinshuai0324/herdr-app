import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

// Use the Mac login session's agent, never a forwarded SSH_AUTH_SOCK or a
// separate agent visible only to the terminal. The private key stays in ssh-add.
function run(program, args, socket = '') {
  return spawnSync(program, args, {
    encoding: 'utf8', timeout: 1500, killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { LC_ALL: 'C', SSH_AUTH_SOCK: socket, SSH_ASKPASS_REQUIRE: 'never', APPLE_SSH_ADD_BEHAVIOR: 'openssh' },
  })
}

function loginSocket() {
  const result = run('/bin/launchctl', ['getenv', 'SSH_AUTH_SOCK'])
  return result.status === 0 ? result.stdout.trim() : ''
}

function containsKey(socket, fingerprint) {
  const result = run('/usr/bin/ssh-add', ['-l', '-E', 'sha256'], socket)
  if (result.status === 1 && result.stdout?.includes('no identities')) return false
  if (result.status !== 0) return null
  return result.stdout.split('\n').some(line => line.split(/\s+/)[1] === fingerprint)
}

// Mutating actions run under vm.lock. Only the preference and an ownership
// marker are persisted, never the list of identities in the user's agent.
export async function vmSSHAgent(vmHome, state, action, getSocket = loginSocket) {
  if (!['status', 'enable', 'disable', 'retire', 'restore'].includes(action)) throw Error('无效的 SSH Agent 操作。')
  const enabled = action === 'enable' || (action !== 'disable' && state.sshAgent?.enabled === true)
  const preference = state.sshAgent ?? {}
  if (action === 'enable' || action === 'disable') {
    preference.enabled = enabled
    state.sshAgent = preference
  }
  const removing = !enabled || action === 'retire'
  if (removing && !preference.managed) return { enabled, status: 'off' }

  const socket = getSocket()
  const agent = socket ? await lstat(socket).catch(() => null) : null
  if (!agent?.isSocket() || agent.uid !== process.getuid()) return { enabled, status: 'unavailable' }
  const directory = join(vmHome, '_config')
  const key = join(directory, 'user')
  const pub = key + '.pub'
  const [dir, privateFile, publicFile] = await Promise.all([directory, key, pub].map(p => lstat(p).catch(() => null)))
  if (!dir?.isDirectory() || !publicFile?.isFile() || !privateFile?.isFile() ||
      [dir, privateFile, publicFile].some(file => file.uid !== process.getuid()) || (privateFile.mode & 0o077)) {
    return { enabled, status: 'invalid-key' }
  }
  const result = run('/usr/bin/ssh-keygen', ['-l', '-E', 'sha256', '-f', pub])
  const fingerprint = result.stdout?.split(/\s+/)[1]
  if (result.status !== 0 || !fingerprint?.startsWith('SHA256:')) return { enabled, status: 'invalid-key' }
  const marker = createHash('sha256').update(`${socket}:${agent.dev}:${agent.ino}:${fingerprint}`).digest('hex')
  const loaded = containsKey(socket, fingerprint)
  if (loaded === null) return { enabled, status: 'unavailable' }
  if (action === 'status') {
    if (!enabled) return { enabled, status: loaded && preference.managed === marker ? 'remove-failed' : 'off' }
    return { enabled, status: loaded ? 'loaded' : 'missing' }
  }

  if (removing) {
    if (loaded && preference.managed === marker) {
      run('/usr/bin/ssh-add', ['-q', '-d', pub], socket)
      if (containsKey(socket, fingerprint) !== false) return { enabled, status: 'remove-failed' }
    }
    delete preference.managed
    return { enabled, status: 'off' }
  }
  if (loaded) {
    if (preference.managed !== marker) delete preference.managed
    return { enabled, status: 'loaded' }
  }
  delete preference.managed
  const added = run('/usr/bin/ssh-add', ['-q', '-k', key], socket)
  if (added.status !== 0) return { enabled, status: 'failed' }
  preference.managed = marker
  return { enabled, status: containsKey(socket, fingerprint) ? 'loaded' : 'failed' }
}
