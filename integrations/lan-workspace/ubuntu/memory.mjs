import { readFile } from 'node:fs/promises'
import { save } from './account-store.mjs'
import { cpus, totalmem } from 'node:os'

const GiB = 1024 ** 3

export function resourceInfo(instance) {
  if (!Number.isSafeInteger(instance.memory) || instance.memory <= 0) throw Error('无法读取虚拟机内存。')
  if (!Number.isSafeInteger(instance.cpus) || instance.cpus <= 0) throw Error('无法读取虚拟机 CPU 核数。')
  return {
    memoryGiB: instance.memory / GiB, maxMemoryGiB: Math.floor(totalmem() / GiB),
    cpus: instance.cpus, maxCpus: cpus().length, vmStatus: instance.status,
  }
}

// Record pane identities before Lima closes SSH. The Mac client can then
// replace just the terminal address in each existing layout slot, even after
// an app restart or if that terminal was started by an older release.
export async function withMemoryRestart(file, panes, operation) {
  const previous = await readFile(file, 'utf8').then(JSON.parse, error => {
    if (error.code === 'ENOENT') return {}
    throw error
  })
  const started = Date.now()
  const journal = Object.create(null)
  for (const [pane, terminal] of Object.entries(panes)) {
    if (!pane || typeof terminal !== 'string' || !/^t[0-9a-z]+$/.test(terminal)) throw Error('无效的虚拟机终端记录。')
    const prior = previous[pane]
    journal[pane] = { terminal, since: prior?.terminal === terminal ? prior.since : started }
  }
  await save(file, journal)
  try { return await operation() }
  finally {
    const until = Date.now()
    for (const entry of Object.values(journal)) entry.until = until
    await save(file, journal)
  }
}

export function resizeMemory(vm, target, expectedStatus) {
  return resizeResource(vm, target, expectedStatus, {
    flag: '--memory', key: 'memoryGiB', max: 'maxMemoryGiB', label: '内存', unit: 'GiB',
  })
}

export function resizeCpus(vm, target, expectedStatus) {
  return resizeResource(vm, target, expectedStatus, {
    flag: '--cpus', key: 'cpus', max: 'maxCpus', label: 'CPU 核数', unit: '核',
  })
}

// The caller holds the account's VM lock. Only edit the requested field in lima.yaml.
async function resizeResource({ ctl, instance, start, restoreGuest }, target, expectedStatus, { flag, key, max, label, unit }) {
  const inspect = async () => JSON.parse(await ctl('list', '--json', instance))
  const edit = value => ctl('edit', '--tty=false', flag, String(value), instance)
  const before = resourceInfo(await inspect())
  const size = Number(target)
  if (!/^[1-9]\d*$/.test(target) || !Number.isSafeInteger(size) || size > before[max]) {
    throw Error(`${label}须为整数，范围为 1 至 ${before[max]} ${unit}。`)
  }
  if (before.vmStatus !== expectedStatus || !['Running', 'Stopped'].includes(before.vmStatus)) {
    throw Error('虚拟机状态已变化，请核对后重试。')
  }
  if (before[key] === size) return before

  const running = before.vmStatus === 'Running'
  try {
    if (running) await ctl('stop', instance)
    await edit(size)
    if (running) await start()
    const after = resourceInfo(await inspect())
    if (after[key] !== size || after.vmStatus !== before.vmStatus) throw Error(`${label}设置未生效。`)
  } catch {
    try {
      const current = resourceInfo(await inspect())
      if (current[key] !== before[key]) {
        if (current.vmStatus !== 'Stopped') await ctl('stop', instance)
        await edit(before[key])
      }
      if (running) {
        await start()
        await restoreGuest()
      }
      const restored = resourceInfo(await inspect())
      if (restored[key] !== before[key] || restored.vmStatus !== before.vmStatus) throw Error('回滚验证失败。')
    } catch {
      throw Error(`${label}调整失败，原虚拟机状态尚未恢复。请检查虚拟机后重试。`)
    }
    throw Error(`${label}调整失败，已恢复原配置。`)
  }
  if (running) {
    try { await restoreGuest() }
    catch (error) { throw Error(`${label}已调整为 ${size} ${unit}，恢复虚拟环境失败：${error.message}`) }
  }
  return { ...before, [key]: size }
}
