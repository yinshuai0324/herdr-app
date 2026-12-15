import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { manageDisk } from './disk.mjs'

const GiB = 1024 ** 3

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'duodian-disk-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'disk'), 'fixture')
  const info = { dir, disk: 20 * GiB, cpus: 2, memory: 4 * GiB, status: 'Running' }
  const vm = {
    data: dir, instance: 'ubuntu',
    async ctl(...args) {
      assert.deepEqual(args, ['list', '--json', 'ubuntu'])
      return JSON.stringify(info)
    },
  }
  return { vm, info }
}

test('disk settings report free bytes for ordinary users on the Ubuntu root filesystem', async t => {
  const { vm } = await fixture(t)
  let query
  vm.guestControl = async (args, input, signal) => {
    query = { args, input, signal }
    return '2031616 4096\n'
  }
  const disk = await manageDisk(vm)
  assert.deepEqual(query.args, ['/usr/bin/stat', '-f', '-c', '%a %S', '/'])
  assert.equal(query.input, undefined)
  assert.ok(query.signal instanceof AbortSignal)
  assert.equal(disk.capacityGiB, 20)
  assert.equal(disk.availableBytes, 7.75 * GiB)
  vm.guestControl = async () => '0 4096\n'
  assert.equal((await manageDisk(vm)).availableBytes, 0)
})

test('reading disk settings does not wake a guest or confuse unavailable space with a full disk', async t => {
  const { vm, info } = await fixture(t)
  let calls = 0
  vm.guestControl = async () => { calls++; throw Error('SSH unavailable') }
  for (const status of ['Stopped', 'Starting']) {
    info.status = status
    assert.equal((await manageDisk(vm)).availableBytes, null)
  }
  assert.equal(calls, 0)
  info.status = 'Running'
  assert.equal((await manageDisk(vm)).availableBytes, null)
  assert.equal(calls, 1)
  for (const output of ['', 'bad data', '-1 4096', '123 0', '9999999 4096']) {
    vm.guestControl = async () => output
    const disk = await manageDisk(vm)
    assert.equal(disk.availableBytes, null)
    assert.equal(disk.capacityGiB, 20)
  }
})
