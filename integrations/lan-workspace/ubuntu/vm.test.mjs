import { loginName } from './identity.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { boundedSetup, imageFor, mountsFor, projectFor, proxyStatus, template, waitForFirewallInstall } from './vm.mjs'

test('status reports verified egress only while the Ubuntu firewall lease is live', () => {
  const snapshot = (ip, seconds) => ip + '\n' + JSON.stringify({ nftables: [{ set: {
    family: 'inet', table: 'duodian', name: 'online', type: 'ifname',
    elem: seconds == null ? [] : [{ elem: { val: 'duodian0', expires: seconds } }],
  } }] })
  assert.deepEqual(proxyStatus(snapshot('2001:db8::1', 13)), { connected: true, ip: '2001:db8::1' })
  assert.deepEqual(proxyStatus(snapshot('192.0.2.5', 0)), { connected: false, ip: '192.0.2.5' })
  assert.deepEqual(proxyStatus(snapshot('192.0.2.5', null)), { connected: false, ip: '192.0.2.5' })
  assert.deepEqual(proxyStatus(snapshot('', 10)), { connected: false, ip: null })
  assert.throws(() => proxyStatus('192.0.2.5\n{"nftables":[]}'))
  assert.throws(() => proxyStatus(snapshot('invalid', 15)))
})

test('a committed install survives a stuck SSH reply and temporarily unreachable guest', async () => {
  let closed = false, probes = 0
  const install = signal => new Promise(resolve => signal.addEventListener('abort', () => {
    closed = true
    resolve()
  }))
  const readRevision = async () => {
    if (++probes === 1) throw new Error('reconnecting')
    return probes === 2 ? 'previous' : 'current'
  }
  await waitForFirewallInstall(install, readRevision, 'current', { intervalMs: 1 })
  assert.equal(closed, true)
  assert.equal(probes, 3)
})

test('a lost SSH connection requires the matching guest receipt; genuine failures surface', async () => {
  const lost = async () => { throw Object.assign(new Error('SSH disconnected'), { exitCode: 255 }) }
  const quick = { intervalMs: 1, reconnectMs: 15 }
  let probes = 0
  await waitForFirewallInstall(lost, async () => ++probes === 2 ? 'current' : 'old', 'current', quick)
  await assert.rejects(waitForFirewallInstall(lost, async () => 'old', 'current', quick), /SSH disconnected/)
  await assert.rejects(waitForFirewallInstall(async () => {}, async () => '', 'current', quick), /尚未确认/)
  await assert.rejects(waitForFirewallInstall(async () => { throw new Error('unpack failed') },
    async () => '', 'current', quick), /unpack failed/)
})

test('an unconfirmed installation times out and releases its transport', async () => {
  let closed = false
  const install = signal => new Promise(resolve => signal.addEventListener('abort', () => {
    closed = true
    resolve()
  }))
  await assert.rejects(waitForFirewallInstall(install, async () => 'old', 'current',
    { timeoutMs: 30, intervalMs: 2 }), { exitCode: 124 })
  assert.equal(closed, true)
})

test('proxy setup distinguishes a stuck command, a busy lock and success', async () => {
  assert.equal(await boundedSetup('/bin/sh', ['-c', 'sleep 30 & wait'], process.env, 100), 124)
  assert.equal(await boundedSetup('/bin/sh', ['-c', 'exit 75'], process.env), 75)
  assert.equal(await boundedSetup('/usr/bin/true', [], process.env), 0)
})

test('Apple Silicon uses the Singapore image on OSS and Intel uses the amd64 Minimal image', async () => {
  const images = JSON.parse(await readFile(new URL('./images.json', import.meta.url)))
  const arm = imageFor(images, 'arm64')
  assert.equal(new URL(arm.url).hostname, 'app-build-apk.oss-cn-shenzhen.aliyuncs.com')
  assert.match(new URL(arm.url).pathname, /\/duodian-ubuntu-24\.04-sg-arm64-\d{8}\.qcow2$/)
  assert.ok(Number.isSafeInteger(arm.size) && arm.size > 0)
  assert.match(imageFor(images, 'x64').url, /\/ubuntu-24\.04-minimal-cloudimg-amd64\.img$/)
  assert.throws(() => imageFor({}, 'arm64'))
  assert.throws(() => imageFor({ arm64: { ...images.arm64, sha256: '' } }, 'arm64'))
})

test('first boot shares no host files and needs no apt downloads before proxy setup', () => {
  const config = template({ sha256: 'a'.repeat(64) }, '/private/tmp/guest.img', [], 'alex_2')
  assert.deepEqual(config.user, { name: 'alex_2', home: '/home/alex_2' })
  assert.deepEqual(config.mounts, [])
  assert.equal(config.base, undefined)
  assert.equal(config.provision[0].skipDefaultDependencyResolution, true)
  assert.equal(config.containerd.user || config.containerd.system, false)
  assert.equal(config.ssh.loadDotSSHPubKeys, false)
})

test('nested projects reuse one export; different folders with the same name stay distinct', () => {
  const mounts = mountsFor(['/a/demo/lib', '/b/demo', '/a/demo'])
  assert.equal(mounts.length, 2)
  assert.notEqual(mounts[0].mountPoint, mounts[1].mountPoint)
  assert.ok(mounts.every(m => m.writable && m.mountPoint.endsWith('/demo')))
})

test('adding a parent keeps existing workspace paths and a sibling gets its own share', () => {
  const child = '/dev/projects/工具'
  const parent = '/dev/projects'
  const original = projectFor(child, [])
  const roots = [parent, child]
  assert.deepEqual(projectFor(child, roots), original)
  assert.equal(projectFor(child + '/src', roots).cwd, original.cwd + '/src')
  assert.equal(projectFor(parent + '/new', roots).mount.location, parent)
  assert.equal(projectFor(parent + '-other', roots).mount.location, parent + '-other')
})

test('Ubuntu logins use unprivileged Linux account names', () => {
  assert.equal(loginName('alex_2'), 'alex_2')
  for (const invalid of [undefined, '', ' alex ', 'alex\n', 'root', '小点', '-ali', 'A', 'a'.repeat(33), 'a b', 'a@b', 'a\nb', '$(id)', '`id`', '\\u']) {
    assert.throws(() => loginName(invalid), /Ubuntu 用户名/)
  }
})
