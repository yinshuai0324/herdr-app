import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { availableSSHPort, ipSSHConnection, pinExistingSSHPort, runningSSHPort, sshAlias } from './ssh-access.mjs'

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'duodian-ssh-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const baseHome = join(home, '.duodian-vm/aaaaaaaaaaaaaaaa')
  const vmHome = join(home, '.duodian-vm/bbbbbbbbbbbbbbbb')
  await mkdir(join(vmHome, '_config'), { recursive: true })
  await mkdir(join(home, '.ssh'))
  return { home, baseHome, vmHome, port: 51007, username: 'alice' }
}

test('IP connections use the guest login, live port and profile-specific keys without a host alias', async t => {
  const options = await fixture(t)
  const { sshTarget, sshCommand } = ipSSHConnection(options)
  assert.equal(sshTarget, 'alice@127.0.0.1')
  assert.ok(sshCommand.endsWith(' ' + sshTarget))
  assert.ok(sshCommand.startsWith('ssh -p 51007 -i ~/.duodian-vm/bbbbbbbbbbbbbbbb/_config/user '))
  assert.ok(sshCommand.includes('UserKnownHostsFile=~/.duodian-vm/bbbbbbbbbbbbbbbb/ubuntu/ssh.known_hosts'))
  assert.ok(sshCommand.includes('StrictHostKeyChecking=yes'))
  assert.doesNotMatch(sshCommand, /lima-ubuntu|duodian-vm\s|ssh\.config/)
  const other = ipSSHConnection({ vmHome: options.baseHome, username: 'bob', port: 51758 })
  assert.ok(other.sshCommand.startsWith('ssh -p 51758 -i ~/.duodian-vm/aaaaaaaaaaaaaaaa/_config/user '))
  assert.ok(other.sshCommand.endsWith(' bob@127.0.0.1'))
  assert.throws(() => ipSSHConnection({ ...options, username: 'alice; echo test' }))
  assert.throws(() => ipSSHConnection({ ...options, port: 0 }))
  assert.throws(() => ipSSHConnection({ ...options, vmHome: '/unexpected' }))
})

test('pin an old running VM without stopping it or replacing custom defaults', async t => {
  const { vmHome } = await fixture(t)
  const info = { status: 'Running', sshAddress: '127.0.0.1', sshLocalPort: 52001, config: { ssh: { localPort: 0 } } }
  const ctl = (...args) => {
    assert.deepEqual(args, ['list', '--json', 'ubuntu'])
    return JSON.stringify(info)
  }
  const defaults = join(vmHome, '_config/default.yaml')
  await pinExistingSSHPort({ vmHome, ctl, instance: 'ubuntu' })
  assert.equal(await readFile(defaults, 'utf8'), 'ssh:\n  localPort: 52001\n')
  await writeFile(defaults, 'cpus: 2\n')
  await pinExistingSSHPort({ vmHome, ctl, instance: 'ubuntu' })
  assert.equal(await readFile(defaults, 'utf8'), 'cpus: 2\n')
  assert.equal(await readFile(join(vmHome, '_config/override.yaml'), 'utf8'), 'ssh:\n  localPort: 52001\n')
  assert.equal(runningSSHPort({ ...info, status: 'Stopped' }), null)
  assert.equal(runningSSHPort({ ...info, sshAddress: '0.0.0.0' }), null)
})

test('a busy port gets a fallback on first assignment only', async t => {
  const busy = createServer()
  await new Promise(resolve => busy.listen(0, '127.0.0.1', resolve))
  t.after(() => busy.close())
  const port = busy.address().port
  const fallback = await availableSSHPort(port)
  assert.ok(fallback > 0 && fallback !== port)
  const info = { status: 'Stopped', config: { ssh: { localPort: port } } }
  const edits = []
  const ctl = (cmd, ...args) => cmd === 'list' ? JSON.stringify(info) : edits.push([cmd, ...args])
  const pin = () => pinExistingSSHPort({ ctl, instance: 'ubuntu' })
  await assert.rejects(pin, /已被占用/)
  info.config.ssh.localPort = fallback
  await pin()
  assert.deepEqual(edits, [])
  info.config.ssh.localPort = 0
  await pin()
  assert.deepEqual(edits[0].slice(0, 3), ['edit', '--tty=false', '--ssh-port'])
  assert.ok(Number(edits[0][3]) > 0)
  assert.equal(edits[0][4], 'ubuntu')
})

test('SSH alias is opt-in, idempotent, and follows the active profile without rewriting user config', async t => {
  const options = await fixture(t)
  const config = join(options.home, '.ssh/config')
  const managed = join(options.home, '.duodian-vm/ssh-aaaaaaaaaaaaaaaa.conf')
  const prior = 'Host elsewhere\n  Port 2222'
  await writeFile(config, prior)
  const alice = sshAlias(options)
  await alice.refresh()
  assert.equal(await readFile(config, 'utf8'), prior)
  await assert.rejects(stat(managed), { code: 'ENOENT' })
  await alice.enable()
  await alice.enable()
  assert.equal(await alice.enabled(), true)
  const expected = prior + '\nHost duodian-vm\n  Include ~/.duodian-vm/ssh-aaaaaaaaaaaaaaaa.conf\n'
  assert.equal(await readFile(config, 'utf8'), expected)
  const bob = sshAlias({ ...options, vmHome: options.baseHome, username: 'bob', port: 52002 })
  await bob.refresh()
  assert.equal(await alice.enabled(), false)
  assert.equal(await bob.enabled(), true)
  assert.equal(await readFile(config, 'utf8'), expected)
  const current = await readFile(managed, 'utf8')
  assert.match(current, /Port 52002\n  User bob\n/)
  assert.match(current, /aaaaaaaaaaaaaaaa\/_config\/user/)
  assert.match(current, /StrictHostKeyChecking yes/)
  assert.equal((await stat(managed)).mode & 0o777, 0o600)
  assert.throws(() => sshAlias({ ...options, username: 'bob\nHost *' }))
})

test('leave existing aliases, wildcard overrides and custom includes alone', async t => {
  const options = await fixture(t)
  const alias = sshAlias(options)
  const config = join(options.home, '.ssh/config')
  const custom = join(options.home, '.ssh/other')
  await writeFile(custom, 'Host duodian-vm\n  HostName another-machine\n')
  for (const content of ['Host DUODIAN-VM\n  User test\n', 'Host *\n  Port 2222\n',
    'Host *\n  UserKnownHostsFile /dev/null\n', 'Include ' + custom + '\n']) {
    await writeFile(config, content)
    await assert.rejects(alias.enable(), /冲突/)
    assert.equal(await readFile(config, 'utf8'), content)
    assert.equal(await alias.enabled(), false)
  }
})
