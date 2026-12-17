import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const exec = promisify(execFile)
// macOS cp supports APFS copy-on-write clones, including sparse VZ disks.
const cloneDisk = (from, to) => exec('/bin/cp', ['-cp', from, to])

export function loginName(name) {
  if (typeof name !== 'string' || name !== name.trim() || !/^[a-z_][a-z0-9_-]{0,31}$/.test(name) || ['root', 'duodian-mihomo', 'duodian-probe'].includes(name)) {
    throw new Error('后端用户名无法用作 Ubuntu 用户名，请联系管理员。需为 1–32 位小写字母、数字、下划线或短横线，以小写字母或下划线开头，且不能是 root。')
  }
  return name
}

const hostnameScript = `set -eu
file=/etc/cloud/cloud.cfg.d/99-duodian-hostname.cfg
if ! grep -Fqx 'preserve_hostname: true' "$file" 2>/dev/null; then
  printf '%s\\n' 'preserve_hostname: true' > "$file"
fi
if ! getent -s files hosts duodian >/dev/null; then
  printf '\\n127.0.1.1 duodian\\n' >> /etc/hosts
fi
if [ "$(hostname)" != duodian ] || [ "$(cat /etc/hostname)" != duodian ]; then
  hostnamectl set-hostname duodian
fi`

const marker = '# duodian-short-login'
// Lima runs boot provisioning before cloud-init creates users or starts their processes.
// Keep numeric ownership, SSH keys and paths used by existing tools.
function bootScript(oldName, name, uid) {
  return `${marker}
(
set -eu
old='${oldName}'
new='${name}'
uid='${uid}'
donefile=/var/lib/duodian-account/short-login-v1
if [ -f "$donefile" ]; then exit 0; fi
test "$(id -un "$uid")" = "$old"
! getent passwd "$new" >/dev/null || exit 1
oldhome=$(getent passwd "$old" | cut -d: -f6)
newhome=/home/$new
test "$oldhome" = "/home/$old"
test -d "$oldhome"
test ! -L "$oldhome"
test ! -e "$newhome"
test ! -L "$newhome"
group=$(id -gn "$old")
if [ "$group" = "$old" ]; then
  ! getent group "$new" >/dev/null || exit 1
  groupmod -n "$new" "$old"
fi
usermod -l "$new" -d "$newhome" -m "$old"
ln -s "$newhome" "$oldhome"
test "$(id -un "$uid")" = "$new"
rules=/etc/sudoers.d/90-cloud-init-users
if [ -f "$rules" ] && grep -q "^$old[[:space:]]" "$rules"; then
  tmp=$(mktemp /etc/sudoers.d/.duodian-XXXXXX)
  trap 'rm -f "$tmp"' EXIT
  sed "s/^$old\\([[:space:]]\\)/$new\\1/" "$rules" > "$tmp"
  chmod 0440 "$tmp"
  visudo -cf "$tmp" >/dev/null
  mv -f "$tmp" "$rules"
fi
for table in /etc/subuid /etc/subgid; do
  if [ -f "$table" ] && grep -q "^$old:" "$table"; then sed -i "s/^$old:/$new:/" "$table"; fi
done
install -d -m 0700 /var/lib/duodian-account
touch "$donefile"
)`
}

// Reusable first-boot account rename for a delivered guest disk whose Linux
// account was packed under another name. Same marker and donefile as the
// workbench rename, so an interrupted migration is never applied twice.
export function renameBoot(oldName, name, uid) {
  const from = loginName(oldName), to = loginName(name)
  if (!Number.isInteger(uid) || uid < 1 || uid > 65534) throw new Error('Ubuntu 登录账号的 UID 无效，请联系管理员。')
  return bootScript(from, to, String(uid))
}

export function guestIdentity({ ctl, instance, config, state, saveState }) {
  const directory = dirname(config)
  const backup = join(directory, '.duodian-short-login-backup')
  const pending = join(directory, '.duodian-short-login-preparing')
  const disk = join(directory, 'disk')
  const exists = async path => stat(path).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e })
  const shell = (...args) => ctl('shell', '--workdir=/', instance, ...args)
  const start = () => ctl('start', '--tty=false', '--timeout=3m', instance)
  async function commit(owner, name, desired) {
    await shell('sudo', '-n', 'sh', '-c', hostnameScript)
    if ((await shell('hostname')).trim() !== 'duodian') throw new Error('Ubuntu 主机名设置失败。')
    state.profileId = owner
    state.guestUsername = name
    if (desired !== name) state.pendingGuestUsername = desired
    else delete state.pendingGuestUsername
    await saveState(state)
  }
  async function finish(owner, name, uid, desired = name) {
    if ((await shell('id', '-un')).trim() !== name || (await shell('id', '-u')).trim() !== uid) {
      throw new Error('Ubuntu 登录账号校验失败。')
    }
    await commit(owner, name, desired)
  }
  async function rollback() {
    const info = JSON.parse((await ctl('list', '--json', instance)).trim())
    if (info.status !== 'Stopped') await ctl('stop', instance)
    // Keep both backups until both original files have been restored.
    for (const [source, dest] of [['disk', disk], ['lima.yaml', config]]) {
      const temp = dest + '.duodian-restore'
      if (source === 'disk') await cloneDisk(join(backup, source), temp)
      else await copyFile(join(backup, source), temp)
      await rename(temp, dest)
    }
    await rm(backup, { recursive: true })
  }
  async function verify(owner, desired) {
    const name = loginName(desired)
    const previousOwner = state.profileId ?? state.guestUsername
    if (previousOwner && previousOwner !== owner) throw Error('已有虚拟机属于其他账号。')
    // The caller holds vm.lock. A staging directory alone means no edits were applied.
    await rm(pending, { recursive: true, force: true })
    let info = JSON.parse(await ctl('list', '--json', instance))
    const uid = String(info.config?.user?.uid)
    if (!/^[1-9][0-9]*$/.test(uid)) throw Error('Ubuntu 用户的 UID 无效。')
    if (await exists(backup)) {
      const change = JSON.parse(await readFile(join(backup, 'change.json'), 'utf8'))
      if (change.owner !== owner || change.name !== name || change.uid !== uid) throw Error('虚拟机迁移记录与当前账号不符。')
      if (info.config.user.name === name) {
        try {
          await start()
          await shell('sudo', '-n', 'test', '-f', '/var/lib/duodian-account/short-login-v1')
          await finish(owner, name, uid)
        } catch (error) {
          await rollback()
          throw new Error('账号迁移失败，已恢复原虚拟机。' + error.message)
        }
        await rm(backup, { recursive: true })
        return
      }
      if (info.config.user.name !== owner || info.status !== 'Stopped') throw Error('请先关闭虚拟机再恢复账号迁移。')
      await rollback()
      info = JSON.parse(await ctl('list', '--json', instance))
    }
    const oldName = loginName(info.config.user.name)
    if (oldName === name) {
      await start()
      await finish(owner, name, uid)
      return
    }
    if (oldName !== owner || info.config.user.home !== '/home/' + oldName) throw Error('原虚拟机的账号或主目录与迁移记录不符。')
    if (info.status === 'Running') {
      // Leave live sessions alone. Retry the migration on the next stopped boot.
      await finish(owner, oldName, uid, name)
      return
    }
    if (info.status !== 'Stopped') throw Error('请等待虚拟机关机完成后重试。')
    try {
      await mkdir(pending, { mode: 0o700 })
      await cloneDisk(disk, join(pending, 'disk'))
      await copyFile(config, join(pending, 'lima.yaml'))
      await writeFile(join(pending, 'change.json'), JSON.stringify({ owner, name, uid }), { mode: 0o600 })
      await rename(pending, backup)
    } catch (error) {
      await rm(pending, { recursive: true, force: true })
      throw new Error('无法备份虚拟机磁盘：' + error.message)
    }
    try {
      const entry = Buffer.from(JSON.stringify({ mode: 'boot', script: bootScript(oldName, name, uid) })).toString('base64')
      // Lima concatenates boot scripts. An installed firewall guard can exit early.
      const edit = '.user.name = "' + name + '" | .user.home = "/home/' + name + '" | .provision = [("' + entry + '" | @base64d | from_json)] + (.provision // [])'
      await ctl('edit', '--tty=false', '--set', edit, instance)
      await start()
      await shell('sudo', '-n', 'test', '-f', '/var/lib/duodian-account/short-login-v1')
      await finish(owner, name, uid)
    } catch (error) {
      await rollback()
      throw new Error('账号迁移失败，已恢复原虚拟机。' + error.message)
    }
    await rm(backup, { recursive: true })
  }
  return { verify }
}
