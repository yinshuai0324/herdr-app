import assert from 'node:assert/strict'
import test from 'node:test'
import { configureAccount, readAccount } from './managed-network.mjs'
import { Readable } from 'node:stream'

const alice = { username: 'alice', token: 'token-a', proxyYaml: 'mode: rule' }

test('checks the guest on repeated logins and handles rotation, account switches and rebuilt guests', async () => {
  let stored = '', applies = 0, healthy = true
  const guest = {
    receipt: async () => stored,
    ensure: async () => { if (!healthy) throw Error() },
    apply: async (hash, raw) => {
      assert.match(hash, /^[a-f0-9]{64}$/)
      assert.equal(raw.toString(), alice.proxyYaml)
      stored = hash
      healthy = true
      applies++
    },
  }
  await configureAccount(alice, guest)
  await configureAccount(alice, guest)
  assert.equal(applies, 1)
  healthy = false
  await configureAccount(alice, guest)
  const rotated = { ...alice, token: 'token-b' }
  await configureAccount(rotated, guest)
  await configureAccount({ ...rotated, username: 'bob' }, guest)
  stored = ''
  await configureAccount({ ...rotated, username: 'bob' }, guest)
  assert.equal(applies, 5)
  await configureAccount(alice, guest, { node: ['203.0.113.9'] })
  assert.equal(applies, 6)
  await configureAccount({ ...alice, expectedIp: '203.0.113.42' }, guest, { node: ['203.0.113.9'] })
  assert.equal(applies, 7)
})

test('rejects incomplete responses before touching the guest and never treats failed apply as success', async () => {
  for (const key of ['username', 'token']) {
    await assert.rejects(configureAccount({ ...alice, [key]: '' }, {}), /信息或代理配置/)
  }
  let empty
  await configureAccount({ ...alice, proxyYaml: '' }, { receipt: async () => '', apply: async (_, raw) => { empty = raw } })
  assert.equal(empty.length, 0)
  let attempts = 0
  const guest = { receipt: async () => '', apply: async () => { if (++attempts === 1) throw Error('apply') } }
  await assert.rejects(configureAccount(alice, guest), /apply/)
  await configureAccount(alice, guest)
  assert.equal(attempts, 2)
})

test('private stdin accepts streamed JSON and redacts parser errors', async () => {
  const raw = Buffer.from(JSON.stringify(alice))
  assert.deepEqual(await readAccount(Readable.from([raw.subarray(0, 9), raw.subarray(9)])), alice)
  await assert.rejects(readAccount(Readable.from([Buffer.from('secret-sample')])), { message: '无法读取登录信息。' })
})
