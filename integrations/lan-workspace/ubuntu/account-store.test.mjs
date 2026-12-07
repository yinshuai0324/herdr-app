import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { accountStore, baseFor } from './account-store.mjs'
import { accountFingerprint } from './managed-network.mjs'

const alice = { username: 'alice', token: 'first-login' }
const bob = { username: 'bob', token: 'other-login' }
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'duodian-accounts-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const home = profile => join(profile, 'lima')
  const guests = new Map()
  await mkdir(join(base, 'ubuntu'))
  async function create(profile, account) {
    const instance = join(home(profile), 'ubuntu')
    await mkdir(instance, { recursive: true })
    await writeFile(join(instance, 'lima.yaml'), '')
    await mkdir(join(profile, 'ubuntu'), { recursive: true })
    await writeFile(join(profile, 'ubuntu/state.json'), JSON.stringify({
      guestUsername: account.username, projects: ['/work'], ready: true,
    }))
    const guest = { running: true, stopFails: false, username: account.username, receipt: accountFingerprint(account) }
    guests.set(profile, guest)
    return guest
  }
  const open = () => accountStore(base, profile => async (op, ...args) => {
    const guest = guests.get(profile)
    if (op === 'list') return JSON.stringify({ status: guest.running ? 'Running' : 'Stopped', config: guest.config })
    if (op === 'stop') {
      if (guest.stopFails) throw Error('stop failed')
      guest.running = false
    } else if (op === 'start') guest.running = true
    else if (op === 'shell') return args.includes('id') ? guest.username : guest.receipt
    else assert.fail(op)
  }, home)
  return { base, create, open }
}

test('switching users isolates scopes, stops the old guest, and restores by username after token rotation', async t => {
  const { base, open, create } = await fixture(t)
  const a = await (await open()).select(alice)
  assert.equal(baseFor(a), base)
  const guest = await create(a, alice)
  guest.stopFails = true
  await assert.rejects((await open()).select(bob), /stop failed/)
  assert.equal((await open()).active(a), 'alice')
  guest.stopFails = false
  const b = await (await open()).select(bob)
  assert.notEqual(a, b)
  assert.equal(guest.running, false)
  assert.equal((await open()).active(a), null)
  await assert.rejects((await open()).logout(a), /已切换/)
  assert.equal((await open()).active(b), 'bob')
  await (await open()).logout(b)
  assert.equal(await (await open()).select({ ...alice, token: 'rotated' }), a)
  const state = JSON.parse(await readFile(join(a, 'ubuntu/state.json')))
  assert.deepEqual(state.projects, ['/work'])
  assert.equal(state.ready, false)
})

test('only the verified legacy account can reattach its guest and root workbench', async t => {
  const { base, open, create } = await fixture(t)
  const legacy = await create(base, alice)
  const b = await (await open()).select(bob)
  assert.notEqual(b, base)
  assert.equal(legacy.running, false)
  assert.equal(await (await open()).select(alice), base)
  await (await open()).logout(base)
  assert.equal(await (await open()).select({ ...alice, token: 'rotated' }), base)
})

test('a legacy guest with an unverified receipt is preserved offline and never replaces an existing account disk', async t => {
  const { base, open, create } = await fixture(t)
  const guest = await create(base, alice)
  const a = await (await open()).select({ ...alice, token: 'different' })
  assert.notEqual(a, base)
  assert.equal(guest.running, false)
  await (await open()).logout(a)
  assert.equal(await (await open()).select(alice), a)
  assert.ok((await readFile(join(base, 'ubuntu/state.json'), 'utf8')).includes('/work'))
})

test('a matching last login cannot claim a legacy guest that previously changed owners', async t => {
  const { base, open, create } = await fixture(t)
  const guest = await create(base, alice)
  guest.config = { provision: [{ script: '# duodian-account-migration\nset -eu' }] }
  assert.notEqual(await (await open()).select(alice), base)
  assert.equal(guest.running, false)
})
