import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { vmSSHAgent } from './ssh-agent.mjs'

// Isolate all key changes from the developer's login agent.
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'dd-agent-'))
  const socket = join(home, 'agent.sock')
  const agent = spawn('/usr/bin/ssh-agent', ['-D', '-a', socket], { stdio: 'ignore' })
  t.after(async () => {
    if (agent.exitCode === null && agent.signalCode === null) {
      const exit = once(agent, 'exit')
      agent.kill()
      await exit
    }
    await rm(home, { recursive: true, force: true })
  })
  await mkdir(join(home, '_config'))
  const key = join(home, '_config/user')
  const other = join(home, 'other')
  for (const file of [key, other]) execFileSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file])
  for (let i = 0; i < 100 && !await lstat(socket).catch(() => false); i++) await delay(10)
  const add = (...args) => execFileSync('/usr/bin/ssh-add', args, {
    env: { SSH_AUTH_SOCK: socket, SSH_ASKPASS_REQUIRE: 'never' }, stdio: 'ignore', timeout: 2000,
  })
  const state = {}
  const run = action => vmSSHAgent(home, state, action, () => socket)
  return { key, other, home, state, run, add }
}

test('auto-load is opt-in and restores the VM key after logout or agent reset', async t => {
  const { state, run, add, key, other } = await fixture(t)
  add(other)
  assert.deepEqual(await run('restore'), { enabled: false, status: 'off' })
  assert.throws(() => add('-T', key + '.pub'))
  assert.deepEqual(await run('enable'), { enabled: true, status: 'loaded' })
  add('-T', key + '.pub')
  const marker = state.sshAgent.managed
  assert.ok(marker)
  await run('restore')
  assert.equal(state.sshAgent.managed, marker)
  add('-d', key + '.pub')
  assert.equal((await run('status')).status, 'missing')
  assert.equal((await run('restore')).status, 'loaded')
  await run('retire')
  assert.throws(() => add('-T', key + '.pub'))
  assert.equal(state.sshAgent.enabled, true)
  assert.equal((await run('restore')).status, 'loaded')
  assert.deepEqual(await run('disable'), { enabled: false, status: 'off' })
  assert.throws(() => add('-T', key + '.pub'))
  add('-T', other + '.pub')
})

test('manually loaded keys survive disabling and account retirement', async t => {
  const { state, run, add, key } = await fixture(t)
  add(key)
  assert.equal((await run('enable')).status, 'loaded')
  assert.equal(state.sshAgent.managed, undefined)
  await run('retire')
  await run('disable')
  add('-T', key + '.pub')
})

test('an unavailable agent or invalid key does not lose the preference', async t => {
  const { state, run, home, key } = await fixture(t)
  assert.deepEqual(await vmSSHAgent(home, state, 'enable', () => ''), { enabled: true, status: 'unavailable' })
  await chmod(key, 0o644)
  assert.equal((await run('restore')).status, 'invalid-key')
  await chmod(key, 0o600)
  assert.equal((await run('restore')).status, 'loaded')
  await assert.rejects(run('unknown'), /无效/)
})
