import { access, link, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { save } from './account-store.mjs'
import { loginName } from './identity.mjs'

const exists = path => access(path).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e })
const oldDiskMount = '/mnt/duodian-image-source'

// Read the stopped VZ disk through a temporary read-only share. Copy on ext4
// inside Linux so that links, owners, sparse files, modes, ACLs and xattrs survive.
const migrateHome = `set -eu
source=$(mktemp -d)
loop=$(losetup --find --show --read-only --partscan "$1/disk.raw")
trap 'umount "$source" 2>/dev/null || :; losetup -d "$loop"; rmdir "$source"' EXIT
udevadm settle
for part in "$loop"p*; do
  [ "$(blkid -s TYPE -o value "$part" || :)" = ext4 ] || continue
  mount -t ext4 -o ro,noload,nodev,nosuid,noexec "$part" "$source"
  if [ -f "$source/etc/os-release" ] && [ -d "$source/home/$2" ] && [ ! -L "$source/home/$2" ]; then
    [ "$(stat -c %u "$source/home/$2")" = "$(id -u "$2")" ]
    [ "$(getent passwd "$2" | cut -d: -f6)" = "/home/$2" ]
    cp -a -x --sparse=always -- "$source/home/$2/." "/home/$2/"
    sync -f "/home/$2"
    exit 0
  fi
  umount "$source"
done
echo '没有找到原系统的用户主目录。' >&2
exit 1`

export function imageUpdate({ vmHome, instance, state, stateFile, owner, ctl, start, template, identity,
  ensureFirewall, restoreProjects, phase }) {
  const current = join(vmHome, instance)
  const txn = join(vmHome, '_image-update')
  const retired = join(vmHome, '_image-update-complete')
  const original = join(txn, 'original')
  const share = join(txn, 'source')
  const journal = join(txn, 'journal.json')
  const info = async () => JSON.parse(await ctl('list', '--json', instance))
  const stop = async () => { if ((await info()).status !== 'Stopped') await ctl('stop', instance) }
  async function finish() {
    // Removing a large directory can be interrupted. Move it out of the
    // recovery path before unlinking any journal or original disk.
    await rm(retired, { recursive: true, force: true })
    await rename(txn, retired)
    await rm(retired, { recursive: true, force: true })
  }
  async function recover({ proxyReady = false } = {}) {
    if (!await exists(journal)) {
      if (await exists(retired)) await rm(retired, { recursive: true, force: true })
      return
    }
    const j = JSON.parse(await readFile(journal, 'utf8'))
    if (j.owner !== owner) throw Error('镜像更新记录属于其他账号。')
    if (j.phase === 'awaiting-proxy') {
      if (proxyReady) await finish()
      return
    }
    if (await exists(original)) {
      if (await exists(current)) {
        if (await exists(join(current, 'lima.yaml'))) await stop()
        await rename(current, join(txn, 'incomplete'))
      }
      await rename(original, current)
    }
    await save(stateFile, j.previous)
    for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, j.previous)
    if (j.running) await start()
    await finish()
  }
  async function apply(image) {
    await recover()
    if (await exists(journal)) throw Error('请重新打开客户端，完成上一次更新的账号配置。')
    if ((state.profileId ?? state.guestUsername) !== owner || !state.ready) throw Error('请先完成当前账号的虚拟环境配置。')
    if (await exists(join(dirname(stateFile), 'disk-resize.json'))) throw Error('请先完成虚拟磁盘扩容。')
    const old = await info()
    const name = loginName(state.guestUsername)
    if (!['Running', 'Stopped'].includes(old.status) || old.config.user?.name !== name ||
        old.config.user.home !== '/home/' + name || !Number.isSafeInteger(old.config.user.uid)) throw Error('当前虚拟机尚未就绪，或用户目录与账号不匹配。')
    for (const folder of state.projects) {
      if (!await stat(folder).then(s => s.isDirectory(), () => false)) throw Error('无法访问项目文件夹，请恢复后重试：' + folder)
    }
    const record = { owner, running: old.status === 'Running', previous: structuredClone(state), phase: 'switching' }
    await mkdir(txn, { mode: 0o700, recursive: true })
    await save(journal, record)
    try {
      state.ready = false
      await save(stateFile, state)
      await phase('正在停止旧虚拟机…')
      await stop()
      await rename(current, original)
      await mkdir(share, { mode: 0o700 })
      await link(join(original, 'disk'), join(share, 'disk.raw'))
      const config = template(image, image.disk, [{ location: share, mountPoint: oldDiskMount, writable: false }], name,
        old.config.ssh?.localPort || old.sshLocalPort || undefined)
      config.user.uid = old.config.user.uid
      config.cpus = old.cpus ?? old.config.cpus ?? config.cpus
      config.memory = old.config.memory ?? config.memory
      config.disk = old.config.disk
      const source = join(txn, 'new.yaml')
      await save(source, config)
      await phase('正在从新镜像创建虚拟机…')
      await ctl('create', '--tty=false', '--name=' + instance, source)
      await start()
      await phase('正在迁移用户主目录…')
      await ctl('shell', '--workdir=/', instance, 'sudo', '-n', 'bash', '-ec', migrateHome, 'bash', oldDiskMount, name)
      await stop()
      await ctl('edit', '--tty=false', '--mount-none', instance)
      await rm(share, { recursive: true })
      await phase('正在恢复项目挂载…')
      await identity.verify(owner, name)
      await ensureFirewall()
      await restoreProjects()
      state.imageSha256 = image.sha256
      state.imageConfigPending = true
      await save(stateFile, state)
      await save(journal, { ...record, phase: 'awaiting-proxy' })
    } catch (e) {
      await phase('正在恢复原虚拟机…').catch(() => {})
      try { await recover() }
      catch (restore) { throw Error('恢复原虚拟机尚未完成，请重启客户端重试。' + restore.message) }
      throw Error('镜像更新失败，已恢复原虚拟机。' + e.message)
    }
  }
  return { apply, recover }
}
