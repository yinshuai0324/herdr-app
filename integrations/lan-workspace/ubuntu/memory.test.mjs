import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { resizeCpus, resizeMemory, withMemoryRestart } from './memory.mjs'

const GiB = 1024 ** 3

function fixture(status = 'Running', failStart = false) {
  const state = { cpus: 2, memory: 2 * GiB, status }
  const actions = []
  const vm = {
    instance: 'ubuntu',
    async ctl(command, ...args) {
      if (command === 'list') return JSON.stringify(state)
      actions.push(command)
      if (command === 'stop') state.status = 'Stopped'
      else {
        assert.equal(command, 'edit')
        assert.equal(args[0], '--tty=false')
        assert.equal(args[3], 'ubuntu')
        assert.equal(state.status, 'Stopped')
        if (args[1] === '--cpus') state.cpus = Number(args[2])
        else {
          assert.equal(args[1], '--memory')
          state.memory = Number(args[2]) * GiB
        }
      }
    },
    async start() {
      actions.push('start')
      if (failStart) { failStart = false; throw Error('start failed') }
      state.status = 'Running'
    },
    async restoreGuest() { actions.push('restore') },
  }
  return { state, vm, actions }
}

test('running guests reboot and restore services; stopped guests only save the new size', async () => {
  for (const status of ['Running', 'Stopped']) {
    const { vm, actions } = fixture(status)
    const updated = await resizeMemory(vm, '1', status)
    assert.equal(updated.memoryGiB, 1)
    assert.equal(updated.vmStatus, status)
    assert.deepEqual(actions, status === 'Running' ? ['stop', 'edit', 'start', 'restore'] : ['edit'])
  }
})

test('validation, stale confirmations and unchanged sizes never stop the VM', async () => {
  const { vm, actions } = fixture()
  for (const target of ['0', '-1', '1.5', '1234567890123', 'NaN']) {
    await assert.rejects(resizeMemory(vm, target, 'Running'), /整数/)
  }
  await assert.rejects(resizeMemory(vm, '1', 'Stopped'), /状态已变化/)
  assert.equal((await resizeMemory(vm, '2', 'Running')).memoryGiB, 2)
  assert.deepEqual(actions, [])
})

test('a failed boot restores the previous memory and brings the original guest back', async () => {
  const { vm, state, actions } = fixture('Running', true)
  await assert.rejects(resizeMemory(vm, '1', 'Running'), /已恢复原配置/)
  assert.deepEqual(state, { cpus: 2, memory: 2 * GiB, status: 'Running' })
  assert.deepEqual(actions, ['stop', 'edit', 'start', 'edit', 'start', 'restore'])
})

test('changing CPU count preserves memory and restores the previous power state', async () => {
  for (const status of ['Running', 'Stopped']) {
    const { vm, state, actions } = fixture(status)
    const updated = await resizeCpus(vm, '1', status)
    assert.equal(updated.cpus, 1)
    assert.equal(updated.maxCpus, cpus().length)
    assert.deepEqual(state, { cpus: 1, memory: 2 * GiB, status })
    assert.deepEqual(actions, status === 'Running' ? ['stop', 'edit', 'start', 'restore'] : ['edit'])
    await resizeCpus(vm, String(updated.maxCpus), status)
    assert.equal(state.cpus, updated.maxCpus)
  }
})

test('invalid CPU counts, stale confirmations and unchanged values never stop the VM', async () => {
  const { vm, state, actions } = fixture()
  state.cpus = 1
  for (const target of ['0', '-1', '1.5', '2e0', '01', '', String(cpus().length + 1)]) {
    await assert.rejects(resizeCpus(vm, target, 'Running'), /整数/)
  }
  await assert.rejects(resizeCpus(vm, '1', 'Stopped'), /状态已变化/)
  assert.equal((await resizeCpus(vm, '1', 'Running')).cpus, 1)
  assert.deepEqual(actions, [])
})

test('a CPU change that fails to boot restores the old CPU count and guest services', async () => {
  const { vm, state, actions } = fixture('Running', true)
  await assert.rejects(resizeCpus(vm, '1', 'Running'), /已恢复原配置/)
  assert.deepEqual(state, { cpus: 2, memory: 2 * GiB, status: 'Running' })
  assert.deepEqual(actions, ['stop', 'edit', 'start', 'edit', 'start', 'restore'])
})

test('a failed remount reports the new CPU count without rebooting again', async () => {
  const { vm, state, actions } = fixture()
  vm.restoreGuest = async () => { throw Error('挂载失败') }
  await assert.rejects(resizeCpus(vm, '1', 'Running'), /CPU 核数已调整为 1 核.*挂载失败/)
  assert.equal(state.cpus, 1)
  assert.deepEqual(actions, ['stop', 'edit', 'start'])
})

test('checkpoints each guest pane before stopping, including when Lima fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'duodian-memory-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'memory-panes.json')
  const read = async () => JSON.parse(await readFile(file, 'utf8'))
  await assert.rejects(withMemoryRestart(file, { p1: 't2', p3: 't9' }, async () => {
    const records = await read()
    assert.equal(records.p1.terminal, 't2')
    assert.equal(records.p3.terminal, 't9')
    assert.equal(records.p1.until, undefined)
    throw Error('stop interrupted')
  }), /stop interrupted/)
  const before = await read()
  assert.ok(before.p1.until >= before.p1.since)
  await withMemoryRestart(file, { p3: 't9', p4: 't10' }, async () => {})
  const after = await read()
  assert.deepEqual(Object.keys(after), ['p3', 'p4'])
  assert.equal(after.p3.since, before.p3.since)
})
