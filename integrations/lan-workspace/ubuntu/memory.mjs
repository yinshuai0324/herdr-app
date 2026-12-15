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
  return resizeResources(vm, { memoryGiB: target }, expectedStatus)
}

export function resizeCpus(vm, target, expectedStatus) {
  return resizeResources(vm, { cpus: target }, expectedStatus)
}

const resources = {
  cpus: { flag: '--cpus', max: 'maxCpus', label: 'CPU 核数', unit: '核' },
  memoryGiB: { flag: '--memory', max: 'maxMemoryGiB', label: '内存', unit: 'GiB' },
}

// Validate the entire request under the VM lock before shutting down. Pass all
// changed flags to a single Lima edit, including when restoring the old values.
export async function resizeResources({ ctl, instance, start, restoreGuest }, targets, expectedStatus) {
  const inspect = async () => resourceInfo(JSON.parse(await ctl('list', '--json', instance)))
  if (!targets || typeof targets !== 'object' || Array.isArray(targets) || !Object.keys(targets).length) {
    throw Error('请指定 CPU 核数或内存。')
  }
  const before = await inspect()
  const changes = {}
  for (const [key, target] of Object.entries(targets)) {
    if (!Object.hasOwn(resources, key)) throw Error('未知的虚拟机资源。')
    const { max, label, unit } = resources[key]
    if (!['string', 'number'].includes(typeof target) || !/^[1-9]\d*$/.test(target) ||
        !Number.isSafeInteger(Number(target)) || Number(target) > before[max]) {
      throw Error(`${label}须为整数，范围为 1 至 ${before[max]} ${unit}。`)
    }
    if (before[key] !== Number(target)) changes[key] = Number(target)
  }
  if (before.vmStatus !== expectedStatus || !['Running', 'Stopped'].includes(before.vmStatus)) {
    throw Error('虚拟机状态已变化，请核对后重试。')
  }
  const keys = Object.keys(changes)
  if (!keys.length) return before
  const label = keys.length === 1 ? resources[keys[0]].label : 'CPU 核数和内存'
  const matches = (info, values) => keys.every(key => info[key] === values[key])
  const edit = values => ctl('edit', '--tty=false',
    ...keys.flatMap(key => [resources[key].flag, String(values[key])]), instance)

  const running = before.vmStatus === 'Running'
  let after
  try {
    if (running) await ctl('stop', instance)
    await edit(changes)
    if (running) await start()
    after = await inspect()
    if (!matches(after, changes) || after.vmStatus !== before.vmStatus) throw Error(`${label}设置未生效。`)
  } catch {
    try {
      const current = await inspect()
      if (!matches(current, before)) {
        if (current.vmStatus !== 'Stopped') await ctl('stop', instance)
        await edit(before)
      }
      if (running) {
        await start()
        await restoreGuest()
      }
      const restored = await inspect()
      if (!matches(restored, before) || restored.vmStatus !== before.vmStatus) throw Error('回滚验证失败。')
    } catch {
      throw Error(`${label}调整失败，原虚拟机状态尚未恢复。请检查虚拟机后重试。`)
    }
    throw Error(`${label}调整失败，已恢复原配置。`)
  }
  if (running) {
    try { await restoreGuest() }
    catch (error) {
      const values = keys.map(key => `${after[key]} ${resources[key].unit}`).join('、')
      throw Error(`${label}已调整为 ${values}，恢复虚拟环境失败：${error.message}`)
    }
  }
  return after
}
