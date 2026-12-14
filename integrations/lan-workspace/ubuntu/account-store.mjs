import { createHash } from 'node:crypto'
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { loginName } from './identity.mjs'
import { accountFingerprint } from './managed-network.mjs'
import { vmSSHAgent } from './ssh-agent.mjs'

export const vmHomeFor = profile => join(homedir(), '.duodian-vm', createHash('sha256').update(profile).digest('hex').slice(0, 16))
export const baseFor = profile => basename(dirname(profile)) === 'accounts' ? dirname(dirname(profile)) : profile
const exists = path => access(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const read = async (path, fallback) => {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error }
}
export async function save(path, value) {
  const temp = path + '.' + process.pid + '.new'
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 })
  await rename(temp, path)
}

// All changes to the registry and VM state run under the installation's vm.lock.
export async function accountStore(base, ctlFor, homeFor = vmHomeFor) {
  const file = join(base, 'ubuntu/accounts.json')
  const record = await read(file, { active: null, legacyOwner: null })
  const profileFor = name => loginName(name) === record.legacyOwner ? base : join(base, 'accounts', name)
  async function stop(profile) {
    if (!await exists(join(homeFor(profile), 'ubuntu/lima.yaml'))) return
    const ctl = ctlFor(profile)
    const info = JSON.parse(await ctl('list', '--json', 'ubuntu'))
    if (info.status !== 'Stopped') await ctl('stop', 'ubuntu')
  }
  async function matchingLegacy(account) {
    const guest = join(homeFor(base), 'ubuntu')
    if (!await exists(join(guest, 'lima.yaml')) || await exists(join(guest, '.duodian-account-backup')) ||
        await exists(join(guest, '.duodian-account-preparing'))) return false
    const state = await read(join(base, 'ubuntu/state.json'), {})
    if (state.guestUsername !== account.username) return false
    // Older builds reassigned the same disk by renaming its guest user. Such a
    // disk may contain another account's files even when its last receipt matches.
    const ctl = ctlFor(base)
    const info = JSON.parse(await ctl('list', '--json', 'ubuntu'))
    if (info.config?.provision?.some(entry => entry.script?.startsWith('# duodian-account-migration'))) return false
    await ctl('start', '--tty=false', '--timeout=5m', 'ubuntu')
    const readGuest = (...args) => ctl('shell', '--workdir=/', 'ubuntu', ...args)
    if ((await readGuest('id', '-un')).trim() !== account.username) return false
    const receipt = await readGuest('sudo', '-n', 'sh', '-c',
      'if test -f /var/lib/duodian-account/network.sha256; then cat /var/lib/duodian-account/network.sha256; fi')
    return receipt.trim() === accountFingerprint(account)
  }
  async function retire(profile) {
    // Stop first so a failed logout can be retried. Never delete the disk or its mounts.
    await stop(profile)
    const statePath = join(profile, 'ubuntu/state.json')
    const state = await read(statePath, null)
    if (state) {
      // A missing or locked Mac agent must not prevent logout.
      if (state.sshAgent?.managed) await vmSSHAgent(homeFor(profile), state, 'retire').catch(() => {})
      await save(statePath, { ...state, ready: false })
    }
  }
  return {
    active(profile) { return record.active && profileFor(record.active) === profile ? record.active : null },
    async select(account) {
      const name = loginName(account.username)
      if (record.active === name) return profileFor(name)
      const privateProfile = join(base, 'accounts', name)
      if (record.active) await retire(profileFor(record.active))
      if (!record.legacyOwner) {
        try {
          if (!await exists(privateProfile) && await matchingLegacy(account)) record.legacyOwner = name
        } finally {
          if (!record.legacyOwner) await retire(base)
        }
      }
      const chosen = profileFor(name)
      await mkdir(chosen, { recursive: true, mode: 0o700 })
      record.active = name
      await save(file, record)
      return chosen
    },
    async logout(profile) {
      if (record.active && profileFor(record.active) !== profile) throw Error('当前账号已切换，请重新打开应用。')
      if (record.active || (!record.legacyOwner && profile === base)) await retire(profile)
      record.active = null
      await save(file, record)
    },
  }
}
