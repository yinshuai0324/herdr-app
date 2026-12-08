import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { configureAccount, readAccount } from './managed-network.mjs'
import { Readable } from 'node:stream'

const alice = { username: 'alice', token: 'token-a', proxyYaml: 'mode: rule' }

test('reuses a healthy proxy across CLI credentials, login tokens and DNS order changes', async () => {
  let stored = '', applies = 0, checks = 0
  const guest = {
    receipt: async () => stored,
    ensure: async () => { checks++ },
    apply: async (hash, raw) => {
      assert.match(hash, /^[a-f0-9]{64}$/)
      assert.equal(raw.toString(), alice.proxyYaml)
      stored = hash
      applies++
    },
  }
  const nodes = { b: ['203.0.113.1', '203.0.113.2'], a: ['203.0.113.3'] }
  await configureAccount(alice, guest, nodes)
  await configureAccount({ ...alice, token: 'token-b', claudeOauthToken: 'new' }, guest,
    { a: nodes.a, b: ['203.0.113.2', '203.0.113.1', '203.0.113.1'] })
  assert.equal(applies, 1)
  assert.equal(checks, 1)
})

test('repairs a changed network, switched account, missing receipt or failed health check', async () => {
  let stored = '', applies = 0
  let account = { ...alice }
  const guest = {
    receipt: async () => stored,
    ensure: async () => { throw Error('damaged guest') },
    apply: async hash => { stored = hash; applies++ },
  }
  await configureAccount(account, guest)
  await configureAccount(account, guest)
  assert.equal(applies, 2)
  guest.ensure = async () => {}
  const nodes = { node: ['203.0.113.1'] }
  await configureAccount(account, guest, nodes)
  account = { ...account, expectedIp: '203.0.113.42' }
  await configureAccount(account, guest, nodes)
  account = { ...account, proxyYaml: 'mode: global' }
  await configureAccount(account, guest, nodes)
  account = { ...account, username: 'bob' }
  await configureAccount(account, guest, nodes)
  stored = '' // Rebuild or an explicit disconnect invalidates even an unchanged assignment.
  await configureAccount(account, guest, nodes)
  assert.equal(applies, 7)
})

test('upgrades an existing verified guest receipt without restarting its proxy', async () => {
  const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
  let stored = hash([hash([alice.username, alice.token]), null, alice.proxyYaml, {}])
  let checks = 0, migrations = 0
  const guest = {
    receipt: async () => stored,
    ensure: async () => { checks++ },
    migrateReceipt: async (previous, next) => {
      assert.equal(previous, stored)
      assert.notEqual(previous, next)
      stored = next
      migrations++
    },
    apply: async () => assert.fail('live proxy was restarted'),
  }
  await configureAccount(alice, guest)
  await configureAccount({ ...alice, token: 'rotated' }, guest)
  assert.equal(migrations, 1)
  assert.equal(checks, 2)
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
