import { readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { resourceInfo } from './memory.mjs'
import { runningSSHPort } from './ssh-access.mjs'
import { save } from './account-store.mjs'

const GiB = 1024 ** 3

// The guest's free blocks for ordinary users exclude ext4's root reserve.
// The Mac disk image size and host free space cannot tell us this value.
async function rootAvailableBytes(guestControl, capacityGiB) {
  try {
    const output = await guestControl(['/usr/bin/stat', '-f', '-c', '%a %S', '/'], undefined, AbortSignal.timeout(2000))
    const match = /^(\d+) ([1-9]\d*)$/.exec(output.trim())
    if (!match) return null
    const bytes = Number(match[1]) * Number(match[2])
    return Number.isSafeInteger(bytes) && bytes <= capacityGiB * GiB ? bytes : null
  } catch {
    // A guest that is still starting should not block the other VM settings.
    return null
  }
}

// The bundled Ubuntu image has a GPT root partition and an ext4 filesystem.
// Derive its device from the root mount and verify both layers after growing.
const growRoot = `set -eu
export LC_ALL=C
part=$(findmnt -n -o SOURCE /)
test "$(findmnt -n -o FSTYPE /)" = ext4
parent=$(lsblk -ndo PKNAME "$part")
disk=/dev/$parent
partname=$(basename "$part")
number=$(cat "/sys/class/block/$partname/partition")
bytes=$(blockdev --getsize64 "$disk")
test "$bytes" = "$1"
offset=$(( $(cat "/sys/class/block/$partname/start") * 512 ))
gap() { echo $(( bytes - offset - $(blockdev --getsize64 "$part") )); }
if [ "$(gap)" -gt 1048576 ]; then growpart "$disk" "$number"; fi
test "$(gap)" -le 1048576
resize2fs "$part"
meta=$(tune2fs -l "$part")
blocks=$(printf '%s\\n' "$meta" | awk '/^Block count:/ {print $3}')
size=$(printf '%s\\n' "$meta" | awk '/^Block size:/ {print $3}')
left=$(( $(blockdev --getsize64 "$part") - blocks * size ))
test "$left" -ge 0 && test "$left" -lt "$size"`

export async function manageDisk({ ctl, instance, data, start, ensureFirewall, guestControl }, target) {
  const pendingFile = join(data, 'disk-resize.json')
  const pending = await readFile(pendingFile, 'utf8').then(JSON.parse, error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  const info = JSON.parse(await ctl('list', '--json', instance))
  const backing = await stat(join(info.dir, 'disk'))
  if (!backing.isFile() || backing.size <= 0) throw Error('无法读取已有虚拟机的系统磁盘。')
  const capacityGiB = Math.max(info.disk, backing.size) / GiB
  if (!Number.isFinite(capacityGiB) || capacityGiB <= 0) throw Error('无法读取虚拟磁盘容量。')
  if (target === undefined) {
    const availableBytes = info.status === 'Running' ? await rootAvailableBytes(guestControl, capacityGiB) : null
    return { capacityGiB, availableBytes, pendingGiB: pending?.targetGiB ?? null, ...resourceInfo(info), sshPort: runningSSHPort(info) }
  }

  const size = Number(target)
  if (!/^[1-9][0-9]*$/.test(target) || !Number.isSafeInteger(size * GiB)) throw Error('请输入有效的整数容量（GiB）。')
  if (pending && pending.targetGiB !== size) throw Error('请先完成上一次扩容。')
  if (size < capacityGiB || (size === capacityGiB && !pending)) throw Error('目标容量须大于当前磁盘容量。')
  if (!['Running', 'Stopped'].includes(info.status)) throw Error('请等待虚拟机完成启动或关机后重试。')

  if (!pending) await save(pendingFile, { targetGiB: size })
  // A previous attempt can leave the configured size ahead of the backing disk.
  if (Math.min(info.disk, backing.size) < size * GiB && info.status === 'Running') await ctl('stop', instance)
  if (info.disk < size * GiB) {
    try {
      await ctl('edit', '--tty=false', '--disk', String(size), instance)
    } catch {
      if (info.status === 'Running') await start()
      // If Lima rejected the edit, the user can choose a different target.
      const current = JSON.parse(await ctl('list', '--json', instance))
      if (current.disk === info.disk) await rm(pendingFile, { force: true })
      throw Error('无法调整虚拟磁盘容量，请检查 Mac 的可用空间后重试。')
    }
  }
  await start()
  await ensureFirewall()
  try {
    await ctl('shell', '--workdir=/', instance, 'sudo', '-n', 'sh', '-ec', growRoot, 'sh', String(size * GiB))
  } catch {
    throw Error('Ubuntu 根分区尚未确认扩容完成，请重试。')
  }
  await rm(pendingFile)
  return { capacityGiB: size, pendingGiB: null }
}
