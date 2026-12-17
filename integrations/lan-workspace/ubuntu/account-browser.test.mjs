import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { accountBrowser, browserHome, browserTemplate, checkGrant, ownership, matchesPreset } from './account-browser.mjs'
import { template } from './vm.mjs'

const guest = 'zhang-san'
const grant = { owner: 'a'.repeat(64), expectedIp: '192.0.2.1', proxyYaml: 'fixture', guestUser: guest }
const image = { disk: '/fixture.img', sha256: 'b'.repeat(64) }
const info = { vmType: 'vz', arch: 'aarch64', cpus: 2, memory: 2 * 1024 ** 3, disk: 20 * 1024 ** 3,
  config: browserTemplate(template, image, { name: guest, uid: 501 }) }
const valid = { connected: true, ip: grant.expectedIp }

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'account-browser-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const base = home
  const dir = browserHome(base, home)
  const events = [], calls = [], input = new PassThrough()
  let status = 'Stopped'
  const deps = {
    base, home, input, template, image: async () => image, sshConfig: join(dir, 'ubuntu/ssh.config'),
    send(msg) { events.push(msg); if (msg.ready) input.end() },
    ctl: async (operation, ...args) => {
      calls.push(operation)
      if (operation === 'list') return JSON.stringify({ ...info, status })
      if (operation === 'start') status = 'Running'
      if (operation === 'stop') status = 'Stopped'
      if (operation === 'delete') assert.equal(args.at(-1), 'ubuntu')
    },
    protect: async () => calls.push('firewall'), proxy: async () => calls.push('proxy'),
    online: async () => valid, quiesce: async () => calls.push('offline'),
    desktop: async op => { calls.push(op); return { status: 'installed' } },
  }
  input.write(JSON.stringify(grant) + '\n')
  return { deps, calls, events, dir }
}

test('fixed separate guest has no host mounts, forwarded agent, automatic ports or pinned dev SSH port', () => {
  const vm = browserTemplate(template, image, { name: guest, uid: 501 })
  assert.deepEqual(vm.mounts, [])
  assert.deepEqual(vm.ssh, { localPort: 0, loadDotSSHPubKeys: false, forwardAgent: false })
  assert.deepEqual(vm.portForwards, [{ guestIP: '0.0.0.0', guestIPMustBeZero: false, proto: 'any', ignore: true }])
  assert.deepEqual([vm.cpus, vm.memory, vm.disk], [2, '2GiB', '20GiB'])
  assert.equal(vm.propagateProxyEnv, false)
  // The delivered disk boots as the recipient's own account, with Lima's guest uid.
  assert.deepEqual([vm.user.name, vm.user.uid], [guest, 501])
  assert.ok(!vm.provision.some(step => step.script.includes('duodian-short-login')))
  const renamed = browserTemplate(template, image, { name: 'li-si', uid: 501, rename: guest })
  assert.equal(renamed.user.name, 'li-si')
  assert.match(renamed.provision[0].script, /old='zhang-san'/)
  assert.ok(matchesPreset(info, guest))
  assert.ok(!matchesPreset({ ...info, config: { ...info.config, user: { name: 'someone-else' } } }, guest))
  assert.ok(!matchesPreset({ ...info, cpus: 4 }))
  assert.ok(!matchesPreset({ ...info, config: { ...vm, mounts: [{ location: '~' }] } }))
  for (const override of [{ owner: '../guest' }, { proxyYaml: ' ' }, { expectedIp: 'invalid' }]) {
    assert.throws(() => checkGrant({ ...grant, ...override }))
  }
  // A name the backend cannot guarantee stays inside the generic guest account.
  assert.equal(checkGrant({ ...grant, guestUser: ' 尹帅 ' }).guestUser, 'developer')
  assert.equal(checkGrant({ ...grant, guestUser: undefined }).guestUser, 'developer')
  assert.equal(checkGrant({ ...grant, guestUser: guest }).guestUser, guest)
})

test('verified session powers down at viewer EOF and persists only until explicit deletion', async t => {
  const { deps, calls, events, dir } = await fixture(t)
  await accountBrowser('open', deps)
  assert.equal(events.at(-1).ready, deps.sshConfig)
  assert.deepEqual(calls, ['create','list','start','firewall','proxy','install','browser','list','offline','stop'])
  assert.equal(await readFile(join(dir, '.duodian-browser'), 'utf8'), grant.owner)
  const manifest = JSON.parse(await readFile(join(dir, 'environment.json'), 'utf8'))
  assert.equal(manifest.format, 'duodian-account-browser-v2')
  assert.equal(manifest.guestUser, guest)
  assert.equal(manifest.hardware.arch, 'aarch64')
  assert.equal(manifest.browser, 'epiphany-browser')
  assert.ok(!JSON.stringify(manifest).includes(grant.owner))
  assert.ok(!JSON.stringify(manifest).includes(grant.proxyYaml))
  assert.match(manifest.deploymentId, /^[a-f0-9-]{36}$/)
  await ownership(deps.base, grant.owner, deps.home)
  assert.equal(JSON.parse(await readFile(join(deps.base, 'account-browser.json'))).deploymentId, manifest.deploymentId)
  assert.equal(await ownership(deps.base, 'd'.repeat(64), deps.home), null)
  assert.ok(!JSON.stringify(events).includes(grant.proxyYaml))
  await accountBrowser('delete', deps)
  assert.equal(events.at(-1).deleted, true)
  await ownership(deps.base, grant.owner, deps.home)
  assert.notEqual(JSON.parse(await readFile(join(deps.base, 'account-browser.json'))).deploymentId, manifest.deploymentId)
  await accountBrowser('delete', deps)
  await assert.rejects(readFile(join(dir, '.duodian-browser')), { code: 'ENOENT' })
})

test('wrong IP or a gate closed during installation prevents the browser opening', async t => {
  for (const [initial, next] of [[{ ...valid, ip: '192.0.2.2' }, valid], [valid, { ...valid, connected: false }]]) {
    const { deps, events, calls } = await fixture(t)
    const statuses = [initial, next]
    deps.online = async () => statuses.shift()
    assert.equal(await accountBrowser('open', deps), false)
    assert.equal(events.at(-1).error, 'ip')
    assert.equal(calls.includes('browser'), false)
    assert.deepEqual(calls.slice(-2), ['offline', 'stop'])
  }
})

test('an early close during boot does not activate the proxy and does stop the guest', async t => {
  const { deps, calls } = await fixture(t)
  const ctl = deps.ctl
  deps.ctl = async (...args) => {
    if (args[0] === 'start') { deps.input.end(); await new Promise(resolve => setImmediate(resolve)) }
    return ctl(...args)
  }
  await accountBrowser('open', deps)
  assert.equal(calls.includes('proxy'), false)
  assert.equal(calls.at(-1), 'stop')
})

test('refuses deletion when the managed directory points elsewhere or its marker is missing', async t => {
  const { deps, dir, calls } = await fixture(t)
  await ownership(deps.base, grant.owner, deps.home)
  const other = join(deps.base, 'developer.disk')
  await writeFile(other, 'keep')
  await symlink(deps.home, join(dir, 'ubuntu'))
  assert.equal(await accountBrowser('delete', deps), false)
  await rm(join(dir, '.duodian-browser'))
  assert.equal(await accountBrowser('delete', deps), false)
  assert.equal(await readFile(other, 'utf8'), 'keep')
  assert.deepEqual(calls, [])
})

test('deleting the environment also clears the delivered whole disk', async t => {
  const { deps, dir } = await fixture(t)
  await accountBrowser('open', deps)
  // The imported guest disk is what a whole-delivery environment really is, and it
  // sits beside the markers rather than inside the VM home.
  const packaged = join(deps.base, 'imported')
  await mkdir(packaged)
  await writeFile(join(packaged, 'disk.img'), 'delivered')
  await accountBrowser('delete', deps)
  for (const left of [join(packaged, 'disk.img'), join(deps.base, 'account-browser.json'), join(dir, '.duodian-browser')]) {
    await assert.rejects(readFile(left), { code: 'ENOENT' })
  }
})

test('a delivered path that is not a real directory of its own is never swept away', async t => {
  const { deps, dir, calls } = await fixture(t)
  await ownership(deps.base, grant.owner, deps.home)
  const keep = join(deps.base, 'elsewhere')
  await mkdir(keep)
  await writeFile(join(keep, 'disk.img'), 'keep')
  await symlink(keep, join(deps.base, 'imported'))
  assert.equal(await accountBrowser('delete', deps), false)
  assert.equal(await readFile(join(keep, 'disk.img'), 'utf8'), 'keep')
  assert.ok(await readFile(join(dir, '.duodian-browser'), 'utf8'))
  assert.deepEqual(calls, [])
})
