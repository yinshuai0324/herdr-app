import test from 'node:test'
import assert from 'node:assert/strict'
import { resizeMemory } from './memory.mjs'

const GiB = 1024 ** 3

function fixture(status = 'Running', failStart = false) {
  const state = { memory: 2 * GiB, status }
  const actions = []
  const vm = {
    instance: 'ubuntu',
    async ctl(command, ...args) {
      if (command === 'list') return JSON.stringify(state)
      actions.push(command)
      if (command === 'stop') state.status = 'Stopped'
      else {
        assert.deepEqual(args.slice(0, 2), ['--tty=false', '--memory'])
        assert.equal(state.status, 'Stopped')
        state.memory = Number(args[2]) * GiB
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
  assert.deepEqual(state, { memory: 2 * GiB, status: 'Running' })
  assert.deepEqual(actions, ['stop', 'edit', 'start', 'edit', 'start', 'restore'])
})
