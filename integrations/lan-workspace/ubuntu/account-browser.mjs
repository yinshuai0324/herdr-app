// A disposable Lima instance. Never select, log out, resize or mount a
// workbench profile here. Cross-account delivery uses the pinned base image and
// the package cache collected before a user has access to the VM.
import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { diskFormat, prepareRemoval, transferClient } from './vm-transfer.mjs'
import { loginName, renameBoot } from './identity.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const metadata = path => lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e })
export const browserHome = (base, home = homedir()) =>
  join(home, '.duodian-vm', 'open-' + digest(base).slice(0, 12))

// Pin the deployment recipe independently of a developer's adjustable VM.
// A deployment ID identifies the environment, never a browser or a device
// credential. Each new VM still gets new machine identities and SSH keys.
// The disk size is also the whole-disk delivery's capacity contract: a receiver
// cannot grow or shrink a delivered guest filesystem.
export const diskBytes = 20 * 1024 ** 3
export const preset = Object.freeze({
  vmType: 'vz', os: 'Linux', arch: 'aarch64', cpus: 2, memory: '2GiB', disk: '20GiB',
  nestedVirtualization: false, timezone: 'Asia/Singapore',
  vmOpts: { vz: { diskImageFormat: 'raw', rosetta: { enabled: false, binfmt: false } } },
  audio: { device: '', microphone: false }, video: { display: 'none' },
  networks: [], networkOpts: { hostLoopback: false }, additionalDisks: [], blockDevices: [],
})

// `guest.name` is the Linux account inside the delivered disk. A disk packed for
// another name is renamed on first boot instead of being refused.
export function browserTemplate(template, image, guest) {
  const name = loginName(guest?.name)
  // Lima's own guest uid on a Mac host is 501, so only a plain positive uid is required.
  const uid = Number.isInteger(guest?.uid) && guest.uid >= 1 && guest.uid <= 65534 ? guest.uid : undefined
  const vm = {
    ...template(image, image.disk, [], name, 0), ...preset,
    // No developer callbacks, published guest ports or Mac project mounts.
    user: { name, home: '/home/' + name, comment: 'Duodian', shell: '/bin/bash', ...(uid === undefined ? {} : { uid }) },
    portForwards: [{ guestIP: '0.0.0.0', guestIPMustBeZero: false, proto: 'any', ignore: true }],
  }
  if (guest?.rename && guest.rename !== name) {
    vm.provision = [{ mode: 'boot', script: renameBoot(guest.rename, name, uid) }, ...vm.provision]
  }
  return vm
}

// Verify Lima's effective configuration before boot. Local Lima defaults
// and previous edits must not silently change this machine or expose mounts.
export function matchesPreset(info, user = 'provisioner') {
  const cfg = info.config
  const forward = cfg?.portForwards?.[0]
  return info.vmType === preset.vmType && info.arch === preset.arch && info.cpus === preset.cpus &&
    info.memory === 2 * 1024 ** 3 && info.disk === diskBytes &&
    cfg?.os === preset.os && cfg.timezone === preset.timezone && cfg.user?.name === loginName(user) &&
    cfg.nestedVirtualization === false && cfg.vmOpts?.vz?.diskImageFormat === 'raw' &&
    cfg.vmOpts.vz.rosetta?.enabled === false && !cfg.audio?.device && !cfg.audio?.microphone &&
    cfg.video?.display === 'none' && cfg.networkOpts?.hostLoopback === false &&
    !['mounts', 'additionalDisks', 'blockDevices', 'networks', 'copyToHost'].some(k => cfg[k]?.length) &&
    cfg.ssh?.localPort === 0 && !cfg.ssh.forwardAgent && !cfg.ssh.loadDotSSHPubKeys &&
    cfg.portForwards?.length === 1 && forward.ignore && forward.guestIP === '0.0.0.0' &&
    forward.proto === 'any' && forward.guestIPMustBeZero === false
}

export function checkGrant(grant) {
  if (typeof grant?.owner !== 'string' || !/^[a-f0-9]{64}$/.test(grant.owner) || !isIP(grant.expectedIp) ||
      typeof grant.proxyYaml !== 'string' || !grant.proxyYaml.trim() ||
      Buffer.byteLength(grant.proxyYaml) > 4194304) throw Error('invalid grant')
  // The delivered disk boots as this account, so its name must be a safe Linux
  // login name. An unusable name falls back to the generic guest account.
  try { grant.guestUser = loginName(grant.guestUser) } catch { grant.guestUser = 'developer' }
  return grant
}

// The account baked into an existing guest disk, read back from the config this
// client wrote. Older 开户机 instances still carry the generic provisioner name.
async function packagedUser(config) {
  try { return loginName(JSON.parse(await readFile(config, 'utf8'))?.user?.name) }
  catch { return 'provisioner' }
}

// A pair of markers also guards the partial-create/partial-delete cases.
// vmHome, the guest name and the delete target never come from the login.
export async function ownership(base, owner, home = homedir(), deploymentId) {
  const dir = browserHome(base, home)
  const file = join(base, 'account-browser.json')
  const marker = join(dir, '.duodian-browser')
  const prior = await metadata(file)
  const folder = await metadata(dir)
  if (prior && !prior.isFile() || folder && !folder.isDirectory()) throw Error('invalid directory')
  if (prior) {
    const record = JSON.parse(await readFile(file, 'utf8'))
    if (!/^[a-f0-9]{64}$/.test(record.owner)) throw Error('invalid owner')
    if ((owner && record.owner !== owner) || (deploymentId && record.deploymentId !== deploymentId)) return null
    if (folder && (!(await metadata(marker))?.isFile() ||
        await readFile(marker, 'utf8') !== record.owner)) throw Error('unmanaged VM')
  } else if (folder || !owner) throw Error('unmanaged VM')
  if (owner && !folder) {
    if (!prior) await writeFile(file, JSON.stringify({ owner, deploymentId: deploymentId ?? randomUUID() }), { flag: 'wx', mode: 0o600 })
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(marker, owner, { flag: 'wx', mode: 0o600 })
  }
  return { dir, file }
}

// Only a window holding the per-installation lock can enter this routine.
// A single JSON line brings the grant; EOF is the lifetime of the viewer.
export async function accountBrowser(op, { base, ctl, image, template, protect, proxy, online, desktop,
  quiesce, sshConfig, source, fetcher, home = homedir(), input = process.stdin, send = msg => console.log(JSON.stringify(msg)) }) {
  let stage = 'check', closed = false
  const controller = new AbortController()
  const { signal } = controller
  let end
  const finished = new Promise(resolve => { end = () => { closed = true; controller.abort(); resolve() } })
  const check = () => { if (closed) throw Error('window closed') }
  const progress = (value, detail) => { check(); stage = value; send({ stage, ...detail }) }
  const fail = value => { stage = value; throw Error(value) }
  const stop = async () => {
    const info = JSON.parse(await ctl('list', '--json', 'ubuntu'))
    if (info.status !== 'Stopped') {
      await quiesce().catch(() => {})
      await ctl('stop', 'ubuntu')
    }
    return info
  }
  try {
    let grant, transfer, received, recipient
    const inbox = /\/received-[a-f0-9]{64}$/.test(base)
    if (inbox !== ['receive', 'delete-received'].includes(op)) fail('check')
    if (['open', 'send', 'status', 'receive'].includes(op)) {
      input.once('end', end).once('error', end).once('close', end)
      let line = ''
      input.setEncoding('utf8')
      const value = await new Promise((resolve, reject) => {
        finished.then(() => reject(Error('closed')))
        const read = chunk => {
          line += chunk
          if (line.length > 25 * 1024 * 1024) { reject(Error('large')); return }
          if (!line.includes('\n')) return
          input.off('data', read)
          try { resolve(JSON.parse(line)) } catch { reject(Error('invalid input')) }
          line = ''
        }
        input.on('data', read)
      })
      check()
      if (op === 'open') grant = checkGrant(value)
      else {
        recipient = value.recipient
        transfer = transferClient({ auth: value, source, progress, signal, fetcher })
        if (op === 'receive') {
          grant = checkGrant(value)
          if (!base.endsWith('/received-' + grant.owner)) fail('check')
          received = await transfer.receive(base)
          image = received.image
          check()
        }
      }
    } else if (!['delete', 'delete-received'].includes(op)) throw Error('invalid operation')
    const removeImport = op === 'delete-received' ? await prepareRemoval(base) : null
    if (removeImport && !await metadata(join(base, 'account-browser.json'))) {
      // Download was committed but first boot never created the VM.
      if (await metadata(browserHome(base, home))) fail('check')
      progress('delete')
      await removeImport()
      send({ deleted: true })
      return
    }
    // A whole disk carries its own desktop; the older package delivery rebuilds it.
    const whole = received?.format === diskFormat
    const owned = await ownership(base, grant?.owner, home, received?.deploymentId)
    if (!owned) fail('other')
    const { dir, file } = owned
    const config = join(dir, 'ubuntu/lima.yaml')
    const instance = await metadata(join(dir, 'ubuntu'))
    if (instance && !instance.isDirectory()) fail('check')
    const present = await metadata(config)
    if (present && !present.isFile()) fail('check')
    const guest = present ? await packagedUser(config) : grant?.guestUser ?? 'provisioner'
    if (op === 'status' || op === 'send') {
      const assignment = JSON.parse(await readFile(file, 'utf8'))
      const layer = await metadata(join(dir, 'desktop.pkg'))
      if (op === 'status') {
        const state = await transfer.status(dir, assignment)
        const needsLayer = ['unsent', 'expired', 'uploading'].includes(state)
        send({ delivery: needsLayer && !layer?.isFile() ? 'noLayer' : state })
        return
      }
      if (recipient !== assignment.owner) fail('recipient')
      if (!present || !(await metadata(join(dir, '.prepared')))?.isFile()) fail('incomplete')
      if (!layer?.isFile()) fail('noLayer')
      progress('stopping')
      const info = await stop()
      if (!matchesPreset(info, guest)) fail('check')
      if (JSON.parse(await ctl('list', '--json', 'ubuntu')).status !== 'Stopped') fail('stopping')
      progress('image')
      send({ delivery: await transfer.upload(dir, assignment, await image()) })
      return
    }
    if (op === 'delete' || op === 'delete-received') {
      progress('delete')
      if (present) {
        await stop()
        await ctl('delete', '--tty=false', 'ubuntu')
      }
      await rm(dir, { recursive: true, force: true })
      await rm(file)
      if (removeImport) await removeImport()
      send({ deleted: true })
      return
    }
    if (!present) {
      progress(whole ? 'disk' : 'image')
      const source = join(dir, 'browser.yaml')
      const verifiedImage = await image()
      const { deploymentId } = JSON.parse(await readFile(file, 'utf8'))
      // Only allowlisted, non-secret reproducibility metadata leaves the VM
      // configuration. Do not serialize the grant or copy the proxy assignment.
      const manifest = {
        format: whole ? 'duodian-account-browser-v2' : 'duodian-account-browser-v1',
        deploymentId, imageSha256: received?.imageSha256 ?? verifiedImage.sha256, guestUser: guest,
        hardware: preset, desktop: { width: 1360, height: 850, depth: 24 }, browser: 'epiphany-browser',
      }
      await writeFile(join(dir, 'environment.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 })
      const boot = whole
        ? { name: guest, uid: received.guest.uid, rename: received.guest.name }
        : { name: guest }
      await writeFile(source, JSON.stringify(browserTemplate(template, verifiedImage, boot)), { mode: 0o600 })
      check()
      await ctl('create', '--tty=false', '--name=ubuntu', source)
    }
    progress('boot')
    if (!matchesPreset(await stop(), guest)) fail('check')
    check()
    try {
      await ctl('start', '--tty=false', '--timeout=5m', 'ubuntu')
      progress('protect')
      await protect(guest)
      progress('proxy')
      await proxy(grant)
      grant.proxyYaml = ''
      const verified = async () => {
        const status = await online()
        if (status.error || status.ip !== grant.expectedIp) fail('ip')
        return status.connected === true
      }
      progress('ip')
      const deadline = Date.now() + 90000
      while (!await verified()) {
        check()
        if (Date.now() > deadline) fail('ip')
        await sleep(1200)
      }
      progress('install')
      const prepared = await metadata(join(dir, '.prepared'))
      // Never derive an installation layer from a guest that has been used.
      const capture = source && !received && !prepared && !await metadata(join(dir, 'desktop.pkg'))
      let job = whole ? null : await desktop(received ? 'restore' : capture ? 'capture' : 'install', received?.layer)
      if (job?.status === 'installing') {
        const timeout = Date.now() + 45 * 60000
        while (job.status === 'installing') {
          check()
          if (Date.now() >= timeout) fail('install')
          await sleep(2200)
          check()
          job = await desktop('status')
        }
      }
      if (job && job.status !== 'installed') fail('install')
      if (capture) {
        progress('capture')
        await desktop('export-layer', join(dir, 'desktop.pkg'))
      }
      progress(received ? 'desktop' : 'browser')
      if (!await verified()) fail('ip')
      await desktop(received ? 'received' : 'browser')
      check()
      if (!await verified()) fail('ip')
      if (!prepared) await writeFile(join(dir, '.prepared'), '', { mode: 0o600, flag: 'wx' })
      if (received?.ack) {
        // The host confirms after the first RFB frame, not merely sshd startup.
        const displayed = new Promise(resolve => {
          let ack = ''
          const confirm = chunk => {
            ack += chunk
            if (!ack.includes('\n') && ack.length < 64) return
            input.off('data', confirm)
            resolve(ack === 'displayed\n')
          }
          input.on('data', confirm)
        })
        send({ ready: sshConfig, confirm: true })
        if (!await Promise.race([displayed, finished])) return
        try {
          if (!await verified()) fail('ip')
          await received.ack()
          send({ delivery: 'imported' })
        } catch {
          if (stage === 'ip') throw Error('offline')
          if (!closed) send({ delivery: 'retryAck' })
        }
      } else send({ ready: sshConfig })
      await finished
    } finally {
      await stop().catch(() => fail('stopping'))
    }
  } catch {
    if (!closed) send({ error: stage })
    return false
  } finally { input.destroy() }
}
