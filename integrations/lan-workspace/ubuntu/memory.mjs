import { totalmem } from 'node:os'

const GiB = 1024 ** 3

export function memoryInfo(instance) {
  if (!Number.isSafeInteger(instance.memory) || instance.memory <= 0) throw Error('无法读取虚拟机内存。')
  return { memoryGiB: instance.memory / GiB, maxMemoryGiB: Math.floor(totalmem() / GiB), vmStatus: instance.status }
}

// The caller holds the account's VM lock. Lima persists this setting in lima.yaml.
export async function resizeMemory({ ctl, instance, start, restoreGuest }, target, expectedStatus) {
  const inspect = async () => JSON.parse(await ctl('list', '--json', instance))
  const edit = gib => ctl('edit', '--tty=false', '--memory', String(gib), instance)
  const before = memoryInfo(await inspect())
  const size = Number(target)
  if (!/^[1-9]\d*$/.test(target) || !Number.isSafeInteger(size) || size > before.maxMemoryGiB) {
    throw Error(`内存须为 1 至 ${before.maxMemoryGiB} GiB 的整数。`)
  }
  if (before.vmStatus !== expectedStatus || !['Running', 'Stopped'].includes(before.vmStatus)) {
    throw Error('虚拟机状态已变化，请核对后重试。')
  }
  if (before.memoryGiB === size) return before

  const running = before.vmStatus === 'Running'
  try {
    if (running) await ctl('stop', instance)
    await edit(size)
    if (running) await start()
    const after = memoryInfo(await inspect())
    if (after.memoryGiB !== size || after.vmStatus !== before.vmStatus) throw Error('内存设置未生效。')
  } catch {
    try {
      const current = memoryInfo(await inspect())
      if (current.memoryGiB !== before.memoryGiB) {
        if (current.vmStatus !== 'Stopped') await ctl('stop', instance)
        await edit(before.memoryGiB)
      }
      if (running) {
        await start()
        await restoreGuest()
      }
    } catch {
      throw Error('内存调整失败，原虚拟机状态尚未恢复。请检查虚拟机后重试。')
    }
    throw Error('内存调整失败，已恢复原配置。')
  }
  if (running) {
    try { await restoreGuest() }
    catch (error) { throw Error(`内存已调整为 ${size} GiB，恢复虚拟环境失败：${error.message}`) }
  }
  return { ...before, memoryGiB: size }
}
